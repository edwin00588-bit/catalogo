const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const basicAuth = require('express-basic-auth');

require('dotenv').config({ path: path.join(__dirname, '.env') });

const PORT = process.env.PORT || 3001;
const DATA_FILE = path.join(__dirname, 'products.json');
const SALES_FILE = path.join(__dirname, 'sales.json');
const PAYMENT_METHODS = ['efectivo', 'transferencia', 'fiado'];

if (!process.env.AUTH_USER || !process.env.AUTH_PASS) {
  throw new Error('Faltan AUTH_USER / AUTH_PASS. Defínelos en el archivo .env.');
}

const app = express();
app.use(cors());
app.use(basicAuth({
  users: { [process.env.AUTH_USER]: process.env.AUTH_PASS },
  challenge: true,
  realm: 'Tienda de la Confianza'
}));
app.use(express.json());
app.use(express.static(__dirname));

function readProducts() {
  if (!fs.existsSync(DATA_FILE)) return [];
  const raw = fs.readFileSync(DATA_FILE, 'utf-8');
  return raw.trim() ? JSON.parse(raw) : [];
}

function writeProducts(products) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(products, null, 2));
}

function readSales() {
  if (!fs.existsSync(SALES_FILE)) return [];
  const raw = fs.readFileSync(SALES_FILE, 'utf-8');
  return raw.trim() ? JSON.parse(raw) : [];
}

function writeSales(sales) {
  fs.writeFileSync(SALES_FILE, JSON.stringify(sales, null, 2));
}

app.get('/api/products', (req, res) => {
  res.json(readProducts());
});

app.post('/api/products', (req, res) => {
  const { name, category, price, stock } = req.body;

  if (typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'El nombre es obligatorio.' });
  }
  const parsedPrice = Number(price);
  if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
    return res.status(400).json({ error: 'El precio debe ser un número válido.' });
  }

  const products = readProducts();
  const nextId = products.reduce((max, p) => Math.max(max, p.id), 0) + 1;

  const product = {
    id: nextId,
    name: name.trim(),
    category: (typeof category === 'string' && category.trim()) || 'General',
    price: parsedPrice,
    stock: stock === null || stock === undefined || stock === '' ? null : Number(stock)
  };

  products.unshift(product);
  writeProducts(products);
  res.status(201).json(product);
});

app.delete('/api/products/:id', (req, res) => {
  const id = Number(req.params.id);
  const products = readProducts();
  const next = products.filter((p) => p.id !== id);

  if (next.length === products.length) {
    return res.status(404).json({ error: 'Producto no encontrado.' });
  }

  writeProducts(next);
  res.status(204).end();
});

app.post('/api/sales', (req, res) => {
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

  const products = readProducts();
  const saleItems = [];

  for (const { productId, qty } of items) {
    const product = products.find((p) => p.id === Number(productId));
    const quantity = Number(qty);

    if (!product) {
      return res.status(400).json({ error: `Producto ${productId} no encontrado.` });
    }
    if (!Number.isInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ error: `Cantidad inválida para ${product.name}.` });
    }
    if (product.stock !== null && product.stock !== undefined && quantity > product.stock) {
      return res.status(400).json({ error: `Stock insuficiente para ${product.name}.` });
    }
    saleItems.push({ productId: product.id, name: product.name, price: product.price, qty: quantity });
  }

  saleItems.forEach((item) => {
    const product = products.find((p) => p.id === item.productId);
    if (product.stock !== null && product.stock !== undefined) {
      product.stock -= item.qty;
    }
  });
  writeProducts(products);

  const total = saleItems.reduce((sum, item) => sum + item.price * item.qty, 0);
  const sales = readSales();
  const nextId = sales.reduce((max, s) => Math.max(max, s.id), 0) + 1;

  const sale = {
    id: nextId,
    date: new Date().toISOString(),
    items: saleItems,
    total,
    paymentMethod,
    customerName: paymentMethod === 'fiado' ? customerName.trim() : null
  };

  sales.unshift(sale);
  writeSales(sales);
  res.status(201).json(sale);
});

app.get('/api/sales', (req, res) => {
  res.json(readSales());
});

app.listen(PORT, () => {
  console.log(`API de productos escuchando en http://localhost:${PORT}`);
});
