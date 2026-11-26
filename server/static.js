// Servidor de archivos estáticos de la web. Solo sirve lo necesario: nunca el código del servidor,
// las pruebas, la base de datos ni el repositorio.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};
const ALLOWED = [/^\/$/, /^\/index\.html$/, /^\/(css|js|vendor)\//];

/** Responde con el archivo si está permitido. Devuelve false si la ruta no corresponde a la web. */
function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  // La ruta ya viene decodificada: se rechaza todo lo que no sea una ruta limpia (".." incluso tras decodificar
  // "%2e%2e" o "%2f", barras invertidas, caracteres nulos) ANTES de mirar la lista de rutas permitidas.
  if (pathname.includes('\0') || pathname.includes('\\') || pathname.split('/').includes('..') || path.posix.normalize(pathname) !== pathname) return false;
  const file = path.join(ROOT, pathname);
  if (!file.startsWith(ROOT + path.sep) || !ALLOWED.some((re) => re.test(pathname))) return false;
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('No encontrado');
      return;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
  return true;
}

module.exports = { serveStatic };
