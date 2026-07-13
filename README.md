# Tienda de la Confianza

Catálogo de productos con carrito de venta (efectivo, transferencia o fiado), protegido con usuario y contraseña. Los datos (productos y ventas) se guardan en una base de datos PostgreSQL.

## Uso local

```
npm install
npm start
```

Abre http://localhost:3001 — el navegador pedirá usuario y contraseña (ver `.env`).

## Variables de entorno

Copia `.env.example` a `.env` y define:

- `AUTH_USER` — usuario de acceso a la tienda.
- `AUTH_PASS` — contraseña de acceso.
- `DATABASE_URL` — connection string de tu base de datos PostgreSQL (por ejemplo de [Neon](https://neon.tech)).
- `PORT` — opcional, puerto del servidor (por defecto 3001; en Render lo asigna automáticamente).

Al arrancar, el servidor crea automáticamente las tablas `products` y `sales` si no existen.

## Desplegar en Render

1. Sube este proyecto a un repositorio de GitHub (crea el repo en https://github.com/new, luego `git init`, `git add`, `git commit`, `git remote add origin ...`, `git push`).
2. Entra a https://render.com, crea una cuenta gratuita y elige **New > Web Service**.
3. Conecta el repositorio de GitHub que acabas de crear.
4. Configura:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
5. En la sección **Environment**, agrega las variables `AUTH_USER`, `AUTH_PASS` y `DATABASE_URL` (usa el connection string de tu base de datos Neon).
6. Despliega. Render te da una URL pública (`https://tu-app.onrender.com`) — esa es la que puedes abrir desde el celular o cualquier lugar.

**Nota:** en el plan gratuito de Render, el servicio "se duerme" tras ~15 minutos sin uso; la primera visita después de eso puede tardar hasta 50 segundos. Los datos, al estar en Neon (no en disco local), sí persisten sin importar cuántas veces se reinicie el servicio.
