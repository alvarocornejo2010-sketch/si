// Servidor estático mínimo, sin dependencias: `npm start` y abre http://localhost:8080
// (Abrir index.html con doble clic también funciona, pero las notificaciones del
// navegador solo se pueden activar desde localhost o https.)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};
// Solo se sirve lo necesario para la app: nunca node_modules, tests ni el repositorio.
const ALLOWED = [/^\/$/, /^\/index\.html$/, /^\/(css|js|vendor)\//];

http
  .createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch (_) {
      res.writeHead(400).end('Solicitud no válida');
      return;
    }
    if (pathname === '/') pathname = '/index.html';
    const file = path.join(ROOT, pathname);
    if (!file.startsWith(ROOT + path.sep) || !ALLOWED.some((re) => re.test(pathname))) {
      res.writeHead(404).end('No encontrado');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404).end('No encontrado');
        return;
      }
      res.writeHead(200, {
        'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    });
  })
  .listen(PORT, HOST, () => console.log(`Radar de trading en http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}`));
