// Servidor estático mínimo, sin dependencias: `npm run web` y abre http://localhost:8080
// Solo sirve la web (cálculo en el navegador). Para el servidor completo (vigilante, API y avisos)
// usa `npm start`.
const http = require('node:http');
const { serveStatic } = require('./server/static.js');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';

http
  .createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch (_) {
      res.writeHead(400).end('Solicitud no válida');
      return;
    }
    // La web pregunta aquí si hay un servidor completo; este solo sirve archivos. Se responde 200 para
    // que no aparezca un error en la consola del navegador.
    if (pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ mode: 'static' }));
      return;
    }
    if (!serveStatic(req, res, pathname)) res.writeHead(404).end('No encontrado');
  })
  .listen(PORT, HOST, () => console.log(`Radar de trading (solo web) en http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}`));
