require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const cleanUrl = (process.env.DATABASE_URL || '').replace(/&?channel_binding=require/g, '');
const pool = new Pool({
  connectionString: cleanUrl,
  ssl: { rejectUnauthorized: false }
});

// Helper: busca o crea el día actual en T_Año -> T_Mes -> T_Dia
async function obtenerIdDiaHoy(client) {
  const hoy = new Date();
  const anio = hoy.getFullYear();
  const meses = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  const mesNombre = meses[hoy.getMonth()];
  const diaNum = hoy.getDate();

  let r = await client.query('SELECT id_año FROM t_año WHERE año = $1', [anio]);
  const idAnio = r.rows[0]?.id_año || (await client.query('INSERT INTO t_año (año) VALUES ($1) RETURNING id_año', [anio])).rows[0].id_año;

  r = await client.query('SELECT id_mes FROM t_mes WHERE id_año = $1 AND nombre_mes = $2', [idAnio, mesNombre]);
  const idMes = r.rows[0]?.id_mes || (await client.query('INSERT INTO t_mes (id_año, nombre_mes) VALUES ($1, $2) RETURNING id_mes', [idAnio, mesNombre])).rows[0].id_mes;

  r = await client.query('SELECT id_dia FROM t_dia WHERE id_mes = $1 AND nro_dia = $2', [idMes, diaNum]);
  const idDia = r.rows[0]?.id_dia || (await client.query('INSERT INTO t_dia (id_mes, nro_dia) VALUES ($1, $2) RETURNING id_dia', [idMes, diaNum])).rows[0].id_dia;

  return idDia;
}

// ==========================================================
// RUTAS PÚBLICAS (PARA EL CLIENTE EN LA WEB)
// ==========================================================

// Cliente llena sus datos y envía solicitud de cotización
app.post('/api/public/solicitud', async (req, res) => {
  const { nombres, dni, ruc, celular, correo, direccion, id_producto, medidas, cantidad } = req.body;
  if (!nombres || !dni || dni.length !== 8 || !id_producto) {
    return res.status(400).json({ error: 'Completa tus nombres, un DNI válido de 8 dígitos y elige un mueble.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Registra cliente nuevo o actualiza si ya existía con ese DNI
    const cliRes = await client.query(
      `INSERT INTO t_cliente (nombres, dni, ruc, celular, correo, direccion)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (dni) DO UPDATE SET
         nombres = EXCLUDED.nombres,
         ruc = COALESCE(NULLIF(EXCLUDED.ruc, ''), t_cliente.ruc),
         celular = EXCLUDED.celular,
         correo = EXCLUDED.correo,
         direccion = EXCLUDED.direccion
       RETURNING id_cliente, nombres`,
      [nombres.trim(), dni.trim(), ruc?.trim() || null, celular?.trim() || null, correo?.trim() || null, direccion?.trim() || null]
    );
    const idCliente = cliRes.rows[0].id_cliente;

    // 2. Busca el precio real del mueble en T_Producto
    const prodRes = await client.query('SELECT nombre, precio, medidas FROM t_producto WHERE id_producto = $1', [id_producto]);
    if (!prodRes.rows.length) throw new Error('Producto no encontrado.');
    const prod = prodRes.rows[0];
    const cant = Math.max(1, Number(cantidad) || 1);
    const precioEst = Number(prod.precio) * cant;

    // 3. Asigna automáticamente un vendedor de T_Empleado
    const empRes = await client.query(
      `SELECT id_empleado FROM t_empleado
       ORDER BY CASE WHEN cargo = 'Vendedor' THEN 0 ELSE 1 END, id_empleado LIMIT 1`
    );
    if (!empRes.rows.length) throw new Error('No hay empleados registrados para atender la solicitud.');
    const idEmpleado = empRes.rows[0].id_empleado;

    // 4. Guarda la cotización en T_Cotizacion
    const cotRes = await client.query(
      `INSERT INTO t_cotizacion (id_cliente, id_empleado, id_producto, medidas, cantidad, diseno_aprobado, precio_est)
       VALUES ($1, $2, $3, $4, $5, FALSE, $6) RETURNING *`,
      [idCliente, idEmpleado, id_producto, medidas?.trim() || prod.medidas, cant, precioEst]
    );

    await client.query('COMMIT');
    res.status(201).json({
      id_cotizacion: cotRes.rows[0].id_cotizacion,
      cliente: cliRes.rows[0].nombres,
      producto: prod.nombre,
      precio_est: precioEst
    });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: e.message });
  } finally {
    client.release();
  }
});

// Cliente consulta el estado de sus cotizaciones y pedidos con su DNI
app.get('/api/public/seguimiento/:dni', async (req, res) => {
  try {
    const dni = req.params.dni.trim();
    const cliRes = await pool.query('SELECT id_cliente, nombres, direccion FROM t_cliente WHERE TRIM(dni) = $1', [dni]);
    if (!cliRes.rows.length) {
      return res.status(404).json({ error: 'No encontramos solicitudes registradas con ese DNI.' });
    }
    const cliente = cliRes.rows[0];

    const { rows } = await pool.query(`
      SELECT ct.id_cotizacion, pr.nombre AS mueble, ct.medidas, ct.cantidad, ct.precio_est,
             ov.id_orden, ov.estado AS estado_orden,
             COALESCE(en.estado_pedido, 'Por programar') AS estado_entrega
      FROM t_cotizacion ct
      JOIN t_producto pr ON ct.id_producto = pr.id_producto
      LEFT JOIN t_orden_venta ov ON ov.id_cotizacion = ct.id_cotizacion
      LEFT JOIN t_entrega en ON en.id_orden = ov.id_orden
      WHERE ct.id_cliente = $1
      ORDER BY ct.id_cotizacion DESC
    `, [cliente.id_cliente]);

    res.json({ cliente, solicitudes: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==========================================================
// RUTAS INTERNAS (PANEL ADMINISTRADOR / VENDEDOR)
// ==========================================================

app.post('/api/login', async (req, res) => {
  const { usuario, contrasena } = req.body;
  try {
    const { rows } = await pool.query(
      'SELECT id_empleado, nombre, cargo, usuario FROM t_empleado WHERE usuario = $1 AND contrasena = $2',
      [usuario, contrasena]
    );
    if (!rows.length) return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/clientes', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM t_cliente ORDER BY id_cliente DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/clientes', async (req, res) => {
  const { nombres, dni, ruc, celular, correo, direccion } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO t_cliente (nombres, dni, ruc, celular, correo, direccion)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [nombres, dni || null, ruc || null, celular, correo, direccion]
    );
    res.status(201).json(rows[0]);
  } catch (e) {
    const msg = e.code === '23505' ? 'Ya existe un cliente registrado con ese DNI.' : e.message;
    res.status(400).json({ error: msg });
  }
});

app.get('/api/productos', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT p.*, c.nombre_cat
      FROM t_producto p
      JOIN t_cate_prod c ON p.id_categoria = c.id_categoria
      ORDER BY p.id_producto
    `);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/categorias', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM t_cate_prod ORDER BY id_categoria');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/productos', async (req, res) => {
  const { id_categoria, nombre, tipo_servicio, medidas, precio } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO t_producto (id_categoria, nombre, tipo_servicio, medidas, precio)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [id_categoria, nombre, tipo_servicio, medidas, precio]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/cotizaciones', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT ct.*, cl.nombres AS cliente, cl.celular, pr.nombre AS producto, em.nombre AS vendedor,
             ov.id_orden
      FROM t_cotizacion ct
      JOIN t_cliente cl ON ct.id_cliente = cl.id_cliente
      JOIN t_producto pr ON ct.id_producto = pr.id_producto
      JOIN t_empleado em ON ct.id_empleado = em.id_empleado
      LEFT JOIN t_orden_venta ov ON ov.id_cotizacion = ct.id_cotizacion
      ORDER BY ct.id_cotizacion DESC
    `);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/cotizaciones', async (req, res) => {
  const { id_cliente, id_empleado, id_producto, medidas, cantidad, precio_est } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO t_cotizacion (id_cliente, id_empleado, id_producto, medidas, cantidad, diseno_aprobado, precio_est)
       VALUES ($1, $2, $3, $4, $5, FALSE, $6) RETURNING *`,
      [id_cliente, id_empleado, id_producto, medidas, cantidad, precio_est]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/cotizaciones/:id/aprobar', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cotRes = await client.query('SELECT * FROM t_cotizacion WHERE id_cotizacion = $1', [req.params.id]);
    if (!cotRes.rows.length) throw new Error('Cotización no encontrada');
    const cot = cotRes.rows[0];

    await client.query('UPDATE t_cotizacion SET diseno_aprobado = TRUE WHERE id_cotizacion = $1', [cot.id_cotizacion]);
    const idDia = await obtenerIdDiaHoy(client);

    const ordenRes = await client.query(
      `INSERT INTO t_orden_venta (id_cotizacion, id_cliente, id_empleado, id_producto, id_dia, total, estado)
       VALUES ($1, $2, $3, $4, $5, $6, 'Aprobada') RETURNING *`,
      [cot.id_cotizacion, cot.id_cliente, cot.id_empleado, cot.id_producto, idDia, cot.precio_est]
    );
    await client.query('COMMIT');
    res.status(201).json(ordenRes.rows[0]);
  } catch (e) {
    await client.query('ROLLBACK');
    const msg = e.code === '23505' ? 'Esta cotización ya generó una orden de venta (UQ).' : e.message;
    res.status(400).json({ error: msg });
  } finally { client.release(); }
});

app.get('/api/ordenes', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT o.id_orden, c.nombres AS cliente, p.nombre AS mueble,
             d.nro_dia || '/' || m.nombre_mes || '/' || a.año AS fecha,
             o.total, o.estado,
             COALESCE(cp.tipo, 'Sin pago') AS comprobante,
             COALESCE(fp.tipo, '-') AS forma_pago
      FROM t_orden_venta o
      JOIN t_cliente c    ON o.id_cliente = c.id_cliente
      JOIN t_producto p   ON o.id_producto = p.id_producto
      JOIN t_dia d        ON o.id_dia = d.id_dia
      JOIN t_mes m        ON d.id_mes = m.id_mes
      JOIN t_año a        ON m.id_año = a.id_año
      LEFT JOIN com_pa cp ON cp.id_orden = o.id_orden
      LEFT JOIN t_pa fp   ON cp.id_forma_pago = fp.id_forma_pago
      ORDER BY o.id_orden DESC
    `);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/ordenes/:id/estado', async (req, res) => {
  try {
    await pool.query('UPDATE t_orden_venta SET estado = $1 WHERE id_orden = $2', [req.body.estado, req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/materiales', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT m.*, pr.razon_social AS proveedor
      FROM t_material m
      JOIN t_proveedor pr ON m.id_proveedor = pr.id_proveedor
      ORDER BY m.id_material
    `);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/materiales/:id/stock', async (req, res) => {
  const { ajuste } = req.body;
  try {
    const { rows } = await pool.query(
      'UPDATE t_material SET stock_actual = GREATEST(0, stock_actual + $1) WHERE id_material = $2 RETURNING *',
      [ajuste, req.params.id]
    );
    res.json(rows[0]);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Servidor activo en http://localhost:${PORT}`));