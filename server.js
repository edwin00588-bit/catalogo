const path = require('path');
const express = require('express');
const cors = require('cors');
const basicAuth = require('express-basic-auth');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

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
    const { name, category, price, stock } = req.body;

    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'El nombre es obligatorio.' });
    }
    const parsedPrice = Number(price);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      return res.status(400).json({ error: 'El precio debe ser un número válido.' });
    }
    const parsedStock = stock === null || stock === undefined || stock === '' ? null : Number(stock);

    const { rows } = await pool.query(
      'INSERT INTO products (name, category, price, stock) VALUES ($1, $2, $3, $4) RETURNING *',
      [name.trim(), (typeof category === 'string' && category.trim()) || 'General', parsedPrice, parsedStock]
    );
    res.status(201).json(rows[0]);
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
      if (product.stock !== null && quantity > product.stock) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Stock insuficiente para ${product.name}.` });
      }
      saleItems.push({ productId: product.id, name: product.name, price: product.price, qty: quantity });
    }

    for (const item of saleItems) {
      await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock IS NOT NULL', [item.qty, item.productId]);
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

app.get('/api/me', requireCustomer, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT * FROM orders WHERE customer_id = $1 AND status = 'pendiente' ORDER BY id DESC",
      [req.customer.id]
    );
    const pendingTotal = rows.reduce((sum, o) => sum + o.total, 0);
    res.json({ id: req.customer.id, name: req.customer.name, pendingTotal, orders: rows });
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
      if (product.stock !== null && quantity > product.stock) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Stock insuficiente para ${product.name}.` });
      }
      orderItems.push({ productId: product.id, name: product.name, price: product.price, qty: quantity });
    }

    for (const item of orderItems) {
      await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock IS NOT NULL', [item.qty, item.productId]);
    }

    const total = orderItems.reduce((sum, item) => sum + item.price * item.qty, 0);
    await client.query(
      'INSERT INTO orders (customer_id, items, total) VALUES ($1, $2, $3)',
      [req.customer.id, JSON.stringify(orderItems), total]
    );

    const { rows: pending } = await client.query(
      "SELECT * FROM orders WHERE customer_id = $1 AND status = 'pendiente' ORDER BY id DESC",
      [req.customer.id]
    );
    const pendingTotal = pending.reduce((sum, o) => sum + o.total, 0);

    await client.query('COMMIT');
    res.status(201).json({ pendingTotal, orders: pending });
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
        COALESCE(SUM(o.total) FILTER (WHERE o.status = 'pendiente'), 0) AS pending_total
      FROM customers c
      LEFT JOIN orders o ON o.customer_id = c.id
      GROUP BY c.id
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
    res.status(201).json({ ...rows[0], pending_total: 0 });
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

app.post('/api/customers/:id/settle', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    await pool.query(
      "UPDATE orders SET status = 'pagado', paid_at = now() WHERE customer_id = $1 AND status = 'pendiente'",
      [id]
    );
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

app.get('/api/orders', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(`
      SELECT o.*, c.name AS customer_name, c.username AS customer_username
      FROM orders o
      JOIN customers c ON c.id = o.customer_id
      ORDER BY o.created_at DESC
    `);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

app.get('/api/stats', requireAuth, async (req, res, next) => {
  try {
    const { rows: debtRows } = await pool.query(
      "SELECT COALESCE(SUM(total), 0) AS total FROM orders WHERE status = 'pendiente'"
    );
    const { rows: profitRows } = await pool.query(`
      SELECT
        COALESCE((SELECT SUM(total) FROM sales WHERE payment_method IN ('efectivo', 'transferencia')), 0)
        + COALESCE((SELECT SUM(total) FROM orders WHERE status = 'pagado'), 0) AS total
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
