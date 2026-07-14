const path = require('path');
const express = require('express');
const cors = require('cors');
const basicAuth = require('express-basic-auth');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const PDFDocument = require('pdfkit');
const multer = require('multer');
const { v2: cloudinary } = require('cloudinary');

require('dotenv').config({ path: path.join(__dirname, '.env') });

const { pool, init } = require('./db');

const PORT = process.env.PORT || 3001;
const PAYMENT_METHODS = ['efectivo', 'transferencia', 'fiado'];

if (!process.env.AUTH_USER || !process.env.AUTH_PASS) {
  throw new Error('Faltan AUTH_USER / AUTH_PASS. Defínelos en el archivo .env.');
}
if (!process.env.JWT_SECRET) {
  throw new Error('Falta JWT_SECRET. Defínelo en el archivo .env.');
}
if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
  throw new Error('Faltan las credenciales de Cloudinary. Defínelas en el archivo .env.');
}

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new Error('El archivo debe ser una imagen.'));
    }
    cb(null, true);
  }
});

const requireAuth = basicAuth({
  users: { [process.env.AUTH_USER]: process.env.AUTH_PASS },
  challenge: true,
  realm: 'Tienda de la Confianza'
});

function requireCustomer(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'No autenticado.' });
  }
  try {
    req.customer = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Sesión inválida o expirada.' });
  }
}

const app = express();
app.use(cors());
app.use(express.json());

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/admin', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.post('/api/upload-image', requireAuth, upload.single('image'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No se recibió ninguna imagen.' });
    }

    const uploadResult = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: 'tienda-de-la-confianza' },
        (err, result) => (err ? reject(err) : resolve(result))
      );
      stream.end(req.file.buffer);
    });

    res.json({ url: uploadResult.secure_url });
  } catch (err) {
    next(err);
  }
});

app.get('/api/products', async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM products ORDER BY id DESC');
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

app.post('/api/products', requireAuth, async (req, res, next) => {
  try {
    const { name, category, price, stock, imageUrl } = req.body;

    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'El nombre es obligatorio.' });
    }
    const parsedPrice = Number(price);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      return res.status(400).json({ error: 'El precio debe ser un número válido.' });
    }
    const parsedStock = stock === null || stock === undefined || stock === '' ? null : Number(stock);

    const { rows } = await pool.query(
      'INSERT INTO products (name, category, price, stock, image_url) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [
        name.trim(),
        (typeof category === 'string' && category.trim()) || 'General',
        parsedPrice,
        parsedStock,
        typeof imageUrl === 'string' && imageUrl.trim() ? imageUrl.trim() : null
      ]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    next(err);
  }
});

app.put('/api/products/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const { name, category, price, stock, imageUrl } = req.body;

    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'El nombre es obligatorio.' });
    }
    const parsedPrice = Number(price);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      return res.status(400).json({ error: 'El precio debe ser un número válido.' });
    }
    const parsedStock = stock === null || stock === undefined || stock === '' ? null : Number(stock);

    const { rows } = await pool.query(
      'UPDATE products SET name = $1, category = $2, price = $3, stock = $4, image_url = $5 WHERE id = $6 RETURNING *',
      [
        name.trim(),
        (typeof category === 'string' && category.trim()) || 'General',
        parsedPrice,
        parsedStock,
        typeof imageUrl === 'string' && imageUrl.trim() ? imageUrl.trim() : null,
        id
      ]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Producto no encontrado.' });
    }
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

app.delete('/api/products/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const { rows } = await pool.query('DELETE FROM products WHERE id = $1 RETURNING id', [id]);

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Producto no encontrado.' });
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

app.post('/api/sales', requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { items, paymentMethod, customerName } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'La venta debe incluir al menos un producto.' });
    }
    if (!PAYMENT_METHODS.includes(paymentMethod)) {
      return res.status(400).json({ error: 'Método de pago inválido.' });
    }
    if (paymentMethod === 'fiado' && (typeof customerName !== 'string' || !customerName.trim())) {
      return res.status(400).json({ error: 'El nombre del cliente es obligatorio para ventas fiadas.' });
    }

    await client.query('BEGIN');

    const ids = items.map(({ productId }) => Number(productId));
    const { rows: products } = await client.query('SELECT * FROM products WHERE id = ANY($1::int[])', [ids]);

    const saleItems = [];
    for (const { productId, qty } of items) {
      const product = products.find((p) => p.id === Number(productId));
      const quantity = Number(qty);

      if (!product) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Producto ${productId} no encontrado.` });
      }
      if (!Number.isInteger(quantity) || quantity <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Cantidad inválida para ${product.name}.` });
      }
      if (product.stock !== null && product.stock > 0 && quantity > product.stock) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Stock insuficiente para ${product.name}.` });
      }
      saleItems.push({ productId: product.id, name: product.name, price: product.price, qty: quantity });
    }

    for (const item of saleItems) {
      await client.query('UPDATE products SET stock = GREATEST(stock - $1, 0) WHERE id = $2 AND stock IS NOT NULL', [item.qty, item.productId]);
    }

    const total = saleItems.reduce((sum, item) => sum + item.price * item.qty, 0);
    const { rows } = await client.query(
      'INSERT INTO sales (items, total, payment_method, customer_name) VALUES ($1, $2, $3, $4) RETURNING *',
      [JSON.stringify(saleItems), total, paymentMethod, paymentMethod === 'fiado' ? customerName.trim() : null]
    );

    await client.query('COMMIT');
    res.status(201).json(rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

app.get('/api/sales', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM sales ORDER BY id DESC');
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

app.post('/api/customer-login', async (req, res, next) => {
  try {
    const { username, password } = req.body;
    if (typeof username !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Usuario y contraseña son obligatorios.' });
    }

    const { rows } = await pool.query('SELECT * FROM customers WHERE username = $1', [username.trim()]);
    const customer = rows[0];
    if (!customer || !(await bcrypt.compare(password, customer.password_hash))) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
    }

    const token = jwt.sign({ id: customer.id, name: customer.name }, process.env.JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, name: customer.name });
  } catch (err) {
    next(err);
  }
});

async function getCustomerBalance(client, customerId) {
  const { rows } = await client.query(
    `SELECT
      COALESCE((SELECT SUM(total) FROM orders WHERE customer_id = $1), 0) AS purchased,
      COALESCE((SELECT SUM(amount) FROM payments WHERE customer_id = $1), 0) AS paid`,
    [customerId]
  );
  const purchased = Number(rows[0].purchased);
  const paid = Number(rows[0].paid);
  return { purchased, paid, balance: purchased - paid };
}

app.get('/api/me', requireCustomer, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM orders WHERE customer_id = $1 ORDER BY id DESC',
      [req.customer.id]
    );
    const { balance } = await getCustomerBalance(pool, req.customer.id);
    res.json({ id: req.customer.id, name: req.customer.name, pendingTotal: balance, orders: rows });
  } catch (err) {
    next(err);
  }
});

app.post('/api/orders', requireCustomer, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { items } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'El pedido debe incluir al menos un producto.' });
    }

    await client.query('BEGIN');

    const ids = items.map(({ productId }) => Number(productId));
    const { rows: products } = await client.query('SELECT * FROM products WHERE id = ANY($1::int[])', [ids]);

    const orderItems = [];
    for (const { productId, qty } of items) {
      const product = products.find((p) => p.id === Number(productId));
      const quantity = Number(qty);

      if (!product) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Producto ${productId} no encontrado.` });
      }
      if (!Number.isInteger(quantity) || quantity <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Cantidad inválida para ${product.name}.` });
      }
      if (product.stock !== null && product.stock > 0 && quantity > product.stock) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Stock insuficiente para ${product.name}.` });
      }
      orderItems.push({ productId: product.id, name: product.name, price: product.price, qty: quantity });
    }

    for (const item of orderItems) {
      await client.query('UPDATE products SET stock = GREATEST(stock - $1, 0) WHERE id = $2 AND stock IS NOT NULL', [item.qty, item.productId]);
    }

    const total = orderItems.reduce((sum, item) => sum + item.price * item.qty, 0);
    await client.query(
      'INSERT INTO orders (customer_id, items, total) VALUES ($1, $2, $3)',
      [req.customer.id, JSON.stringify(orderItems), total]
    );

    const { rows: allOrders } = await client.query(
      'SELECT * FROM orders WHERE customer_id = $1 ORDER BY id DESC',
      [req.customer.id]
    );
    const { balance } = await getCustomerBalance(client, req.customer.id);

    await client.query('COMMIT');
    res.status(201).json({ pendingTotal: balance, orders: allOrders });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

app.get('/api/customers', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(`
      SELECT c.id, c.name, c.username, c.created_at,
        COALESCE(o.total, 0) AS total_purchased,
        COALESCE(p.total, 0) AS total_paid,
        COALESCE(o.total, 0) - COALESCE(p.total, 0) AS pending_total
      FROM customers c
      LEFT JOIN (SELECT customer_id, SUM(total) AS total FROM orders GROUP BY customer_id) o ON o.customer_id = c.id
      LEFT JOIN (SELECT customer_id, SUM(amount) AS total FROM payments GROUP BY customer_id) p ON p.customer_id = c.id
      ORDER BY c.name
    `);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

app.post('/api/customers', requireAuth, async (req, res, next) => {
  try {
    const { name, username, password } = req.body;
    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'El nombre es obligatorio.' });
    }
    if (typeof username !== 'string' || !username.trim()) {
      return res.status(400).json({ error: 'El usuario es obligatorio.' });
    }
    if (typeof password !== 'string' || password.length < 4) {
      return res.status(400).json({ error: 'La contraseña debe tener al menos 4 caracteres.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      'INSERT INTO customers (name, username, password_hash) VALUES ($1, $2, $3) RETURNING id, name, username, created_at',
      [name.trim(), username.trim(), passwordHash]
    );
    res.status(201).json({ ...rows[0], total_purchased: 0, total_paid: 0, pending_total: 0 });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Ese usuario ya existe.' });
    }
    next(err);
  }
});

app.delete('/api/customers/:id', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const { rows } = await pool.query('DELETE FROM customers WHERE id = $1 RETURNING id', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Cliente no encontrado.' });
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

app.post('/api/customers/:id/payments', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const { amount, note } = req.body;
    const parsedAmount = Number(amount);

    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: 'El abono debe ser un valor mayor a cero.' });
    }

    const { rows: customerRows } = await pool.query('SELECT id FROM customers WHERE id = $1', [id]);
    if (customerRows.length === 0) {
      return res.status(404).json({ error: 'Cliente no encontrado.' });
    }

    await pool.query(
      'INSERT INTO payments (customer_id, amount, note) VALUES ($1, $2, $3)',
      [id, parsedAmount, typeof note === 'string' && note.trim() ? note.trim() : null]
    );

    const balance = await getCustomerBalance(pool, id);
    res.status(201).json(balance);
  } catch (err) {
    next(err);
  }
});

app.get('/api/customers/:id/payments', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const { rows } = await pool.query(
      'SELECT * FROM payments WHERE customer_id = $1 ORDER BY id DESC',
      [id]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

function formatMoney(n) {
  return Number(n).toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
}

function pdfRow(doc, left, right, opts = {}) {
  const y = doc.y;
  const leftX = doc.page.margins.left;
  const rightX = 390;
  doc.fontSize(opts.size || 10).fillColor(opts.color || '#000000')
    .text(left, leftX, y, { width: rightX - leftX - 10 });
  const afterLeftY = doc.y;
  doc.fontSize(opts.size || 10).fillColor(opts.color || '#000000')
    .text(right, rightX, y, { width: 515 - rightX, align: 'right' });
  doc.y = Math.max(afterLeftY, doc.y);
}

app.get('/api/customers/:id/statement', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const from = req.query.from || null;
    const to = req.query.to || null;

    const { rows: customerRows } = await pool.query('SELECT * FROM customers WHERE id = $1', [id]);
    const customer = customerRows[0];
    if (!customer) {
      return res.status(404).json({ error: 'Cliente no encontrado.' });
    }

    const { rows: orders } = await pool.query(
      `SELECT * FROM orders WHERE customer_id = $1
        AND ($2::date IS NULL OR created_at >= $2::date)
        AND ($3::date IS NULL OR created_at < $3::date + INTERVAL '1 day')
       ORDER BY created_at ASC`,
      [id, from, to]
    );
    const { rows: payments } = await pool.query(
      `SELECT * FROM payments WHERE customer_id = $1
        AND ($2::date IS NULL OR created_at >= $2::date)
        AND ($3::date IS NULL OR created_at < $3::date + INTERVAL '1 day')
       ORDER BY created_at ASC`,
      [id, from, to]
    );
    const { balance } = await getCustomerBalance(pool, id);

    const doc = new PDFDocument({ margin: 40, size: 'A4' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="soporte-${customer.username}.pdf"`);
    doc.pipe(res);

    doc.fontSize(18).fillColor('#000000').text('Tienda de la Confianza', { align: 'left' });
    doc.fontSize(11).fillColor('#666666').text('Estado de cuenta / Soporte', { align: 'left' });
    doc.moveDown();

    doc.fontSize(13).fillColor('#000000').text(`Cliente: ${customer.name}`);
    doc.fontSize(10).fillColor('#666666').text(`Usuario: ${customer.username}`);
    const periodText = from || to
      ? `Periodo: ${from || 'inicio'} a ${to || 'hoy'}`
      : 'Historial completo';
    doc.fontSize(10).fillColor('#666666').text(periodText);
    doc.moveDown();

    doc.fontSize(12).fillColor('#000000').text('Compras', { underline: true });
    doc.moveDown(0.3);
    let periodPurchased = 0;
    if (orders.length === 0) {
      doc.fontSize(10).fillColor('#666666').text('Sin compras en este periodo.');
    } else {
      orders.forEach((o) => {
        periodPurchased += Number(o.total);
        const dateText = new Date(o.created_at).toLocaleDateString('es-CO');
        const itemsText = o.items.map((it) => `${it.qty}x ${it.name}`).join(', ');
        pdfRow(doc, `${dateText} — ${itemsText}`, `$${formatMoney(o.total)}`);
        doc.moveDown(0.3);
      });
    }
    doc.moveDown(0.2);
    pdfRow(doc, '', `Subtotal comprado: $${formatMoney(periodPurchased)}`, { size: 11 });
    doc.moveDown();

    doc.fontSize(12).fillColor('#000000').text('Abonos', { underline: true });
    doc.moveDown(0.3);
    let periodPaid = 0;
    if (payments.length === 0) {
      doc.fontSize(10).fillColor('#666666').text('Sin abonos en este periodo.');
    } else {
      payments.forEach((p) => {
        periodPaid += Number(p.amount);
        const dateText = new Date(p.created_at).toLocaleDateString('es-CO');
        const noteText = p.note ? ` — ${p.note}` : '';
        pdfRow(doc, `${dateText}${noteText}`, `$${formatMoney(p.amount)}`);
        doc.moveDown(0.3);
      });
    }
    doc.moveDown(0.2);
    pdfRow(doc, '', `Subtotal abonado: $${formatMoney(periodPaid)}`, { size: 11 });
    doc.moveDown(1);

    pdfRow(doc, '', `Saldo actual: $${formatMoney(balance)}`, { size: 14, color: '#D0201F' });

    doc.end();
  } catch (err) {
    next(err);
  }
});

app.get('/api/stats', requireAuth, async (req, res, next) => {
  try {
    const { rows: debtRows } = await pool.query(`
      SELECT COALESCE(SUM(GREATEST(balance, 0)), 0) AS total FROM (
        SELECT
          COALESCE(o.total, 0) - COALESCE(p.total, 0) AS balance
        FROM customers c
        LEFT JOIN (SELECT customer_id, SUM(total) AS total FROM orders GROUP BY customer_id) o ON o.customer_id = c.id
        LEFT JOIN (SELECT customer_id, SUM(amount) AS total FROM payments GROUP BY customer_id) p ON p.customer_id = c.id
      ) balances
    `);
    const { rows: profitRows } = await pool.query(`
      SELECT
        COALESCE((SELECT SUM(total) FROM sales WHERE payment_method IN ('efectivo', 'transferencia')), 0)
        + COALESCE((SELECT SUM(amount) FROM payments), 0) AS total
    `);
    res.json({
      totalDebt: Number(debtRows[0].total),
      totalProfit: Number(profitRows[0].total)
    });
  } catch (err) {
    next(err);
  }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Error interno del servidor.' });
});

init()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`API de productos escuchando en http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('No se pudo inicializar la base de datos:', err);
    process.exit(1);
  });
