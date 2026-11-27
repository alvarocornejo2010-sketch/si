// API HTTP de solo lectura + servidor de la web. Nunca modifica nada ni expone secretos.
//
//   GET /health                 estado del servicio (para la comprobación de salud de Render); sin sesión, solo {ok}
//   POST /api/login, /api/logout  entrar y salir (solo si hay APP_PASSWORD; todo lo demás exige sesión)
//   GET /api/state              última señal de cada par y temporalidad, con la opinión de cada modelo
//   GET /api/signals            diario de señales (symbol, interval, limit, before)
//   GET /api/alerts             avisos generados (limit, after)
//   GET /api/candles            velas de un par (symbol, interval, limit, since)
const zlib = require('node:zlib');
const { serveStatic } = require('./static.js');
const { createAuth } = require('./auth.js');
const { publicConfig } = require('./config.js');
const MarketData = require('../js/data.js');
const pkg = require('../package.json');

const fail = (status, error) => Object.assign(new Error(error), { status });

/** Precio actual y variación de 24 h a partir de las velas en memoria. */
function liveInfo(candles, interval) {
  if (!candles || candles.length < 2) return { price: null, change24: null };
  const price = candles[candles.length - 1].close;
  const bars = Math.round(86400 / MarketData.INTERVAL_SEC[interval]);
  const ref = candles.length - 1 - bars;
  return { price, change24: ref >= 0 ? (price / candles[ref].close - 1) * 100 : null };
}

function createApi({ config, store, watcher, startedAt, now = Date.now, log = () => {} }) {
  const cfgPublic = publicConfig(config);
  const auth = createAuth(config.auth, { now, trustProxy: config.trustProxy });

  const intParam = (url, name, def, lo, hi) => {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === '') return def;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < lo || n > hi) throw fail(400, `${name} debe ser un entero entre ${lo} y ${hi}`);
    return n;
  };
  const symbolParam = (url, required) => {
    const s = (url.searchParams.get('symbol') || '').toUpperCase();
    if (!s) {
      if (required) throw fail(400, 'Falta el parámetro symbol');
      return undefined;
    }
    if (!config.symbols.includes(s)) throw fail(404, `El par ${s} no está en la lista que vigila el servidor`);
    return s;
  };
  const intervalParam = (url, required) => {
    const i = url.searchParams.get('interval') || '';
    if (!i) {
      if (required) throw fail(400, 'Falta el parámetro interval');
      return undefined;
    }
    if (!config.intervals.includes(i)) throw fail(404, `La temporalidad ${i} no está activa en el servidor (activas: ${config.intervals.join(', ')})`);
    return i;
  };

  function health(authed) {
    // Sin sesión solo se confirma que el servicio vive (lo que necesitan Render y el vigilante externo).
    if (!authed) return { ok: true };
    return {
      ok: true,
      version: pkg.version,
      uptimeSec: Math.round((now() - startedAt) / 1000),
      now: now(),
      dataSource: config.dataSource,
      symbols: config.symbols.length,
      intervals: config.intervals,
      telegram: !!config.telegram,
      lastCycle: watcher.lastCycle,
    };
  }

  function state() {
    const pairs = {};
    for (const r of store.latestSignals()) {
      const live = liveInfo(watcher.getCandles(r.symbol, r.interval), r.interval);
      (pairs[r.symbol] ||= {})[r.interval] = { ...r.analysis, candleTime: r.candleTime, processedAt: r.createdAt, livePrice: live.price, change24: live.change24 };
    }
    return { serverTime: now(), demo: config.dataSource === 'demo', auth: auth.enabled, config: cfgPublic, lastCycle: watcher.lastCycle, pairs };
  }

  async function candles(url) {
    const symbol = symbolParam(url, true);
    const interval = intervalParam(url, true);
    const limit = intParam(url, 'limit', 1000, 1, 1200);
    const since = intParam(url, 'since', 0, 0, 4102444800);
    let cs;
    try {
      cs = await watcher.ensureCandles(symbol, interval, now());
    } catch (e) {
      throw fail(503, 'Todavía no hay datos de mercado para este par');
    }
    const out = cs.filter((c) => c.time >= since).slice(-limit);
    return { symbol, interval, serverTime: now(), candles: out.map((c) => [c.time, c.open, c.high, c.low, c.close, c.volume, c.closed ? 1 : 0]) };
  }

  function sendJson(req, res, status, body) {
    const text = JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (text.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      zlib.gzip(text, (err, buf) => {
        if (err) return res.writeHead(500).end();
        res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
        res.end(req.method === 'HEAD' ? undefined : buf);
      });
      return;
    }
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : text);
  }

  /** Lee un cuerpo JSON pequeño (máx. 2 KB). */
  function readJson(req) {
    return new Promise((resolve, reject) => {
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return reject(fail(415, 'El cuerpo debe ser JSON'));
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 2048) {
          reject(fail(413, 'Cuerpo demasiado grande'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (_) {
          reject(fail(400, 'JSON no válido'));
        }
      });
      req.on('error', reject);
    });
  }

  async function login(req, res) {
    const body = await readJson(req);
    const r = auth.login(req, body && body.password);
    if (r.setCookie) res.setHeader('Set-Cookie', r.setCookie);
    if (r.retryAfter) res.setHeader('Retry-After', String(r.retryAfter));
    if (!r.ok) log('warn', `Acceso rechazado (${r.status})`);
    return sendJson(req, res, r.status, r.ok ? { ok: true } : { error: r.error });
  }

  function logout(req, res) {
    res.setHeader('Set-Cookie', auth.logoutCookie(req));
    return sendJson(req, res, 200, { ok: true });
  }

  return async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      let pathname;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch (_) {
        throw fail(400, 'Dirección no válida');
      }
      if (config.corsOrigin) res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
      if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
        res.writeHead(204, { Allow: 'GET, HEAD, POST, OPTIONS', 'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS' }).end();
        return;
      }
      if (req.method === 'POST' && (pathname === '/api/login' || pathname === '/api/logout')) {
        return pathname === '/api/login' ? await login(req, res) : logout(req, res);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD, OPTIONS');
        throw fail(405, 'Solo se permiten peticiones de lectura');
      }

      const authed = auth.isAuthed(req);
      if (pathname === '/health') return sendJson(req, res, 200, health(authed));
      if (!authed) {
        // Sin sesión: la portada es la pantalla de acceso; todo lo demás se rechaza sin revelar nada.
        if (pathname === '/' || pathname === '/index.html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
          return res.end(req.method === 'HEAD' ? undefined : auth.loginPage());
        }
        throw fail(401, 'Hace falta iniciar sesión');
      }
      if (pathname === '/api/state') return sendJson(req, res, 200, state());
      if (pathname === '/api/signals') {
        const signals = store.signals({
          symbol: symbolParam(url, false),
          interval: intervalParam(url, false),
          limit: intParam(url, 'limit', 100, 1, 500),
          before: intParam(url, 'before', 0, 0, 4102444800) || undefined,
        });
        return sendJson(req, res, 200, { signals });
      }
      if (pathname === '/api/alerts') {
        return sendJson(req, res, 200, { alerts: store.recentAlerts(intParam(url, 'limit', 50, 1, 200), intParam(url, 'after', 0, 0, Number.MAX_SAFE_INTEGER)) });
      }
      if (pathname === '/api/candles') return sendJson(req, res, 200, await candles(url));
      if (pathname.startsWith('/api/')) throw fail(404, 'No existe esa ruta de la API');

      if (!serveStatic(req, res, pathname)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('No encontrado');
      }
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) log('error', `${req.method} ${req.url}: ${e.message}`);
      if (!res.headersSent) sendJson(req, res, status, { error: status >= 500 && !e.status ? 'Error interno' : e.message });
    }
  };
}

module.exports = { createApi, liveInfo };
