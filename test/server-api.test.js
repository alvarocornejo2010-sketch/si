const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { createApp } = require('../server/index.js');
const { regimeSeries, nowAt, scriptedSource, testConfig } = require('./server-helpers.js');

const END = Date.UTC(2026, 10, 26, 12) / 1000;
const N = 1300;
const K0 = N - 170;
const series = regimeSeries(N, END, { seed: 13 });
const TOKEN = '999:TOKEN-SECRETO-DE-PRUEBA';

/** Arranca el servidor completo con reloj simulado y avanza `hours` horas de ciclos. */
async function boot({ hours = 90, env = {}, notifier } = {}) {
  let clock = nowAt(series, K0);
  const config = testConfig({ SYMBOLS: 'AAAUSDT,BBBUSDT', ...env });
  const source = scriptedSource({ AAAUSDT: series, BBBUSDT: regimeSeries(N, END, { seed: 7 }) });
  const app = createApp(config, { source, notifier, now: () => clock, log: () => {} });
  await app.start();
  await app.watcher.chain; // ciclo inicial del planificador
  for (let k = K0 + 1; k <= K0 + hours; k++) {
    clock = nowAt(series, k);
    await app.watcher.runCycle(clock);
  }
  const base = `http://127.0.0.1:${app.address().port}`;
  return { app, base, source, setClock: (v) => (clock = v), get: (p, init) => fetch(base + p, init), json: async (p) => (await fetch(base + p)).json() };
}

const raw = (base, path, headers = {}, method = 'GET') =>
  new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = http.request({ host: u.hostname, port: u.port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });

test('/health informa del estado del servicio y del último ciclo', async () => {
  const s = await boot();
  try {
    const h = await s.json('/health');
    assert.equal(h.ok, true);
    assert.equal(h.dataSource, 'binance');
    assert.equal(h.symbols, 2);
    assert.deepEqual(h.intervals, ['1h']);
    assert.equal(h.telegram, false);
    assert.equal(h.lastCycle.processed, 2);
    assert.equal(h.lastCycle.failed, 0);
    assert.ok(h.uptimeSec >= 0 && h.version);
  } finally {
    await s.app.stop();
  }
});

test('/api/state: última señal de cada par con la opinión de los modelos, precio en vivo y configuración', async () => {
  const s = await boot();
  try {
    const st = await s.json('/api/state');
    assert.equal(st.demo, false);
    assert.deepEqual(st.config.symbols, ['AAAUSDT', 'BBBUSDT']);
    assert.equal(st.config.enterScore, 45);
    assert.equal(st.config.avoidScore, -30);
    assert.deepEqual(Object.keys(st.pairs).sort(), ['AAAUSDT', 'BBBUSDT']);
    const a = st.pairs.AAAUSDT['1h'];
    assert.equal(a.candleTime, series[K0 + 90].time, 'es la última vela cerrada');
    assert.ok(['ENTRAR', 'ESPERAR', 'EVITAR'].includes(a.signal));
    assert.equal(typeof a.score, 'number');
    assert.ok(Array.isArray(a.factors) && a.factors.length === 7);
    assert.equal(a.models[0].id, 'rules');
    assert.equal(a.models[0].status, 'ok');
    assert.ok(a.plan.stop < a.plan.entry && a.plan.entry < a.plan.target);
    assert.equal(a.livePrice, series[K0 + 91].close, 'el precio en vivo es el de la vela en curso');
    assert.equal(typeof a.change24, 'number');
    assert.ok(a.age >= 1);
    assert.equal(st.lastCycle.failed, 0);
  } finally {
    await s.app.stop();
  }
});

test('/api/candles devuelve velas compactas, con since y limit', async () => {
  const s = await boot({ hours: 5 });
  try {
    const all = await s.json('/api/candles?symbol=AAAUSDT&interval=1h');
    assert.equal(all.candles.length, 1000);
    const last = all.candles.at(-1);
    assert.equal(last.length, 7);
    assert.equal(last[0], series[K0 + 6].time, 'termina en la vela en curso');
    assert.equal(last[6], 0, 'la última está abierta');
    assert.equal(all.candles.at(-2)[6], 1, 'las anteriores, cerradas');
    const since = await s.json(`/api/candles?symbol=AAAUSDT&interval=1h&since=${series[K0 + 4].time}`);
    assert.deepEqual(since.candles.map((c) => c[0]), [series[K0 + 4].time, series[K0 + 5].time, series[K0 + 6].time]);
    assert.equal((await s.json('/api/candles?symbol=AAAUSDT&interval=1h&limit=10')).candles.length, 10);
    assert.equal((await s.json('/api/candles?symbol=aaausdt&interval=1h&limit=2')).candles.length, 2, 'el par se admite en minúsculas');
  } finally {
    await s.app.stop();
  }
});

test('/api/signals y /api/alerts: diario y avisos, con filtros y límites', async () => {
  const s = await boot({ env: { ALERT_AVOID: 'true' } });
  try {
    const all = (await s.json('/api/signals?limit=500')).signals;
    assert.equal(all.length, 2 * 91, 'una fila por par y hora');
    const a = (await s.json('/api/signals?symbol=AAAUSDT&interval=1h&limit=5')).signals;
    assert.equal(a.length, 5);
    assert.ok(a.every((r) => r.symbol === 'AAAUSDT'));
    assert.ok(a[0].candleTime > a[4].candleTime, 'de la más reciente a la más antigua');
    const older = (await s.json(`/api/signals?symbol=AAAUSDT&before=${a[4].candleTime}&limit=2`)).signals;
    assert.deepEqual(older.map((r) => r.candleTime), [a[4].candleTime - 3600, a[4].candleTime - 7200]);
    assert.equal(a[0].analysis, undefined, 'el diario no arrastra el análisis completo');

    const alerts = (await s.json('/api/alerts')).alerts;
    assert.ok(alerts.length >= 2);
    assert.ok(alerts[0].id > alerts[1].id, 'el más nuevo primero');
    assert.ok(['entry', 'exit', 'avoid'].includes(alerts[0].event));
    const fresh = (await s.json(`/api/alerts?after=${alerts[1].id}`)).alerts;
    assert.deepEqual(fresh.map((x) => x.id), alerts.filter((x) => x.id > alerts[1].id).map((x) => x.id), '"after" devuelve solo los nuevos');
  } finally {
    await s.app.stop();
  }
});

test('valida los parámetros y responde con errores claros en español', async () => {
  const s = await boot({ hours: 2 });
  try {
    for (const [path, status, fragment] of [
      ['/api/candles', 400, 'Falta el parámetro symbol'],
      ['/api/candles?symbol=AAAUSDT', 400, 'Falta el parámetro interval'],
      ['/api/candles?symbol=ZZZUSDT&interval=1h', 404, 'no está en la lista'],
      ['/api/candles?symbol=AAAUSDT&interval=1d', 404, 'no está activa'],
      ['/api/candles?symbol=AAAUSDT&interval=1h&limit=abc', 400, 'limit debe ser un entero'],
      ['/api/candles?symbol=AAAUSDT&interval=1h&limit=5000', 400, 'entre 1 y 1200'],
      ['/api/signals?limit=0', 400, 'entre 1 y 500'],
      ['/api/signals?limit=-3', 400, 'limit'],
      ['/api/signals?symbol=%27%3B%20DROP%20TABLE%20signals%3B--', 404, 'no está en la lista'],
      ['/api/alerts?limit=9999', 400, 'entre 1 y 200'],
      ['/api/nope', 404, 'No existe esa ruta'],
    ]) {
      const r = await s.get(path);
      const body = await r.json();
      assert.equal(r.status, status, `${path} → ${r.status}`);
      assert.ok(body.error.includes(fragment), `${path}: "${body.error}" no contiene "${fragment}"`);
    }
    const bad = await raw(s.base, '/api/state%zz');
    assert.equal(bad.status, 400, 'una codificación inválida no tumba el servidor');
    assert.equal((await s.get('/health')).status, 200, 'y el servidor sigue vivo');
  } finally {
    await s.app.stop();
  }
});

test('es de solo lectura: rechaza cualquier método que no sea GET, HEAD u OPTIONS', async () => {
  const s = await boot({ hours: 1 });
  try {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const r = await s.get('/api/alerts', { method, body: method === 'DELETE' ? undefined : '{}' });
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.get('allow'), 'GET, HEAD, OPTIONS');
    }
    const pre = await raw(s.base, '/api/state', { Origin: 'https://otra.web', 'Access-Control-Request-Method': 'GET' }, 'OPTIONS');
    assert.equal(pre.status, 204);
    const head = await raw(s.base, '/api/state', {}, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0, 'HEAD no envía cuerpo');
    // Sin CORS configurado no se concede acceso a otros orígenes.
    assert.equal((await s.get('/api/state')).headers.get('access-control-allow-origin'), null);
  } finally {
    await s.app.stop();
  }
});

test('CORS: solo se permite el origen configurado', async () => {
  const s = await boot({ hours: 1, env: { CORS_ORIGIN: 'https://mi-web.example' } });
  try {
    assert.equal((await s.get('/api/state')).headers.get('access-control-allow-origin'), 'https://mi-web.example');
  } finally {
    await s.app.stop();
  }
});

test('sirve la web y nada más: el código del servidor, la base de datos y el repositorio no son accesibles', async () => {
  const s = await boot({ hours: 1 });
  try {
    const home = await s.get('/');
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    assert.match(await home.text(), /Radar de trading/);
    for (const ok of ['/css/style.css', '/js/app.js', '/js/models.js', '/vendor/lightweight-charts.standalone.production.js', '/vendor/fonts/archivo-latin-wdth-normal.woff2']) {
      assert.equal((await s.get(ok)).status, 200, ok);
    }
    for (const nope of [
      '/server/config.js', '/server/store.js', '/package.json', '/README.md', '/.git/config', '/data/radar.sqlite', '/test/helpers.js', '/models/example_server.py', '/tools/export-dataset.js', '/docs/PLAN.md', '/server.js',
      // intentos de salir de la carpeta permitida, con distintas codificaciones
      '/js/../server/config.js', '/js/..%2fserver/config.js', '/js/%2e%2e/server/config.js', '/js/%2e%2e%2fserver%2fconfig.js', '/js/..%5cserver%5cconfig.js',
      '/vendor/..%2f..%2f..%2fetc/passwd', '/js//../server/config.js', '/js/%00.js', '//js/indicators.js',
    ]) {
      const r = await raw(s.base, nope);
      assert.equal(r.status, 404, `${nope} → ${r.status}`);
      assert.ok(!/require\(|DatabaseSync|root:/.test(r.body.toString()), `${nope} filtra contenido`);
    }
    // Una ruta con "./" es solo otra forma de pedir un archivo permitido: se normaliza y se sirve ese mismo.
    assert.equal((await raw(s.base, '/js/./indicators.js')).status, 200);
  } finally {
    await s.app.stop();
  }
});

test('comprime las respuestas grandes si el cliente lo admite', async () => {
  const s = await boot({ hours: 1 });
  try {
    const r = await raw(s.base, '/api/candles?symbol=AAAUSDT&interval=1h', { 'Accept-Encoding': 'gzip' });
    assert.equal(r.headers['content-encoding'], 'gzip');
    const body = JSON.parse(zlib.gunzipSync(r.body).toString());
    assert.equal(body.candles.length, 1000);
    const plain = await raw(s.base, '/api/candles?symbol=AAAUSDT&interval=1h');
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.ok(r.body.length < plain.body.length / 2, 'ocupa menos de la mitad');
    assert.equal(r.headers['cache-control'], 'no-store');
  } finally {
    await s.app.stop();
  }
});

test('sin ciclos todavía: estado vacío y velas descargadas bajo demanda', async () => {
  const config = testConfig({ SYMBOLS: 'AAAUSDT' });
  const source = scriptedSource({ AAAUSDT: series });
  const clock = nowAt(series, K0);
  const app = createApp(config, { source, now: () => clock, log: () => {} });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve)); // sin planificador
  const base = `http://127.0.0.1:${app.address().port}`;
  try {
    const st = await (await fetch(`${base}/api/state`)).json();
    assert.deepEqual(st.pairs, {});
    assert.equal(st.lastCycle, null);
    assert.equal(source.calls.length, 0);
    const c = await (await fetch(`${base}/api/candles?symbol=AAAUSDT&interval=1h`)).json();
    assert.equal(c.candles.length, 1000);
    assert.equal(source.calls.length, 1);
    await fetch(`${base}/api/candles?symbol=AAAUSDT&interval=1h`);
    assert.equal(source.calls.length, 1, 'la segunda vez sale de memoria');
    // Si el mercado no responde, la API lo dice sin caerse.
    source.failing.add('AAAUSDT');
    app.watcher.candles.clear();
    const down = await fetch(`${base}/api/candles?symbol=AAAUSDT&interval=1h`);
    assert.equal(down.status, 503);
    assert.match((await down.json()).error, /Todavía no hay datos/);
  } finally {
    await new Promise((r) => app.server.close(r));
    app.store.close();
  }
});

test('nunca se filtran secretos: ni el token de Telegram ni las URL de los modelos', async () => {
  const sent = [];
  const notifier = { send: async (t) => sent.push(t) };
  const s = await boot({ env: { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '77', ALERT_AVOID: 'true', REMOTE_MODELS: JSON.stringify([{ id: 'otro', url: 'http://modelo.interno:9999/?clave=SECRETO-MODELO', intervals: ['1d'] }]) }, notifier });
  try {
    for (const p of ['/health', '/api/state', '/api/alerts', '/api/signals?limit=500']) {
      const text = await (await s.get(p)).text();
      assert.ok(!text.includes('TOKEN-SECRETO'), `${p} filtra el token`);
      assert.ok(!text.includes('SECRETO-MODELO'), `${p} filtra la URL del modelo`);
      assert.ok(!text.includes('modelo.interno'), `${p} filtra el servidor del modelo`);
    }
    assert.equal((await s.json('/health')).telegram, true, 'sí se dice que Telegram está activo, sin más');
    assert.ok(sent.length > 0, 'los avisos sí salieron por el notificador');
  } finally {
    await s.app.stop();
  }
});

test('un modelo remoto caído no impide el servicio y aparece como no disponible', async () => {
  const s = await boot({ hours: 3, env: { REMOTE_MODELS: JSON.stringify([{ id: 'remoto', name: 'Remoto', url: 'http://127.0.0.1:1', intervals: ['1h'] }]) } });
  try {
    const a = (await s.json('/api/state')).pairs.AAAUSDT['1h'];
    const m = Object.fromEntries(a.models.map((x) => [x.id, x]));
    assert.equal(m.rules.status, 'ok');
    assert.equal(m.remoto.status, 'error');
    assert.equal(a.ensemble.total, 1, 'el consenso se calcula con los que respondieron');
    assert.equal((await s.json('/health')).lastCycle.failed, 0);
  } finally {
    await s.app.stop();
  }
});

test('parar el servidor cierra el puerto y la base de datos sin dejar nada colgado', async () => {
  const s = await boot({ hours: 1 });
  const port = s.app.address().port;
  await s.app.stop();
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`), 'ya no responde');
  assert.throws(() => s.app.store.lastProcessed('AAAUSDT', '1h'), 'la base de datos está cerrada');
});

test('arrancar en un puerto ocupado falla con un error claro', async () => {
  const s = await boot({ hours: 1 });
  try {
    const port = s.app.address().port;
    const other = createApp({ ...testConfig({ SYMBOLS: 'AAAUSDT' }), port, host: '127.0.0.1' }, { source: scriptedSource({}), now: () => nowAt(series, K0), log: () => {} });
    await assert.rejects(other.start(), /EADDRINUSE/);
    other.store.close();
  } finally {
    await s.app.stop();
  }
});
