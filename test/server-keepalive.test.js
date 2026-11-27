const test = require('node:test');
const assert = require('node:assert/strict');
const { startKeepAlive } = require('../server/keepalive.js');
const { parseConfig } = require('../server/config.js');
const { createApp } = require('../server/index.js');
const { regimeSeries, nowAt, scriptedSource, testConfig } = require('./server-helpers.js');

const manualTimers = () => {
  const t = { fn: null, ms: null, cleared: false };
  t.setTimer = (fn, ms) => ((t.fn = fn), (t.ms = ms), { unref() {}, id: 1 });
  t.clearTimer = () => (t.cleared = true);
  return t;
};
const res = (status) => ({ ok: status >= 200 && status < 300, status });

test('se visita a sí mismo por su dirección pública, cada N minutos', async () => {
  const t = manualTimers();
  const calls = [];
  const ka = startKeepAlive({ url: 'https://radar.onrender.com/', everyMin: 10, fetchImpl: async (u, i) => (calls.push([u, i.headers['User-Agent']]), res(200)), setTimer: t.setTimer, clearTimer: t.clearTimer });
  assert.equal(t.ms, 10 * 60 * 1000);
  assert.equal(ka.target, 'https://radar.onrender.com/health', 'sin doble barra');
  assert.equal(await ka.ping(), true);
  assert.deepEqual(calls, [['https://radar.onrender.com/health', 'radar-keepalive']]);
  ka.stop();
  assert.equal(t.cleared, true);
});

test('los fallos se registran sin saturar y la recuperación se anota; nunca lanza', async () => {
  const logs = [];
  let ok = false;
  const ka = startKeepAlive({ url: 'https://x.test', everyMin: 5, fetchImpl: async () => { if (!ok) throw new TypeError('fetch failed'); return res(200); }, setTimer: manualTimers().setTimer, clearTimer() {}, log: (l, m) => logs.push([l, m]) });
  for (let i = 0; i < 7; i++) assert.equal(await ka.ping(), false);
  const warns = logs.filter((l) => l[0] === 'warn');
  assert.equal(warns.length, 2, 'avisa en el 1.º y en el 6.º fallo, no en todos');
  assert.match(warns[0][1], /falló \(1\): fetch failed/);
  ok = true;
  assert.equal(await ka.ping(), true);
  assert.ok(logs.some((l) => l[0] === 'info' && /recuperado tras 7 fallos/.test(l[1])));
  const ka2 = startKeepAlive({ url: 'https://x.test', everyMin: 5, fetchImpl: async () => res(503), setTimer: manualTimers().setTimer, clearTimer() {}, log: (l, m) => logs.push([l, m]) });
  assert.equal(await ka2.ping(), false, 'un 503 también cuenta como fallo');
});

test('un servicio que no responde en 20 s se da por fallido', async () => {
  const logs = [];
  const ka = startKeepAlive({ url: 'https://x.test', everyMin: 5, fetchImpl: (u, i) => new Promise((_, rej) => i.signal.addEventListener('abort', () => rej(Object.assign(new Error('abortado'), { name: 'AbortError' })))), setTimer: manualTimers().setTimer, clearTimer() {}, log: (l, m) => logs.push(m) });
  const real = global.setTimeout;
  global.setTimeout = (fn, ms) => real(fn, ms >= 20000 ? 10 : ms); // acorta solo el límite de 20 s
  try {
    assert.equal(await ka.ping(), false);
  } finally {
    global.setTimeout = real;
  }
  assert.match(logs[0], /sin respuesta en 20 s/);
});

test('configuración: se activa sola en Render y se puede desactivar o cambiar', () => {
  assert.equal(parseConfig({}).keepAlive, null, 'en local no hace nada');
  assert.deepEqual(parseConfig({ RENDER_EXTERNAL_URL: 'https://radar.onrender.com/' }).keepAlive, { url: 'https://radar.onrender.com', everyMin: 10 });
  assert.equal(parseConfig({ RENDER_EXTERNAL_URL: 'https://radar.onrender.com', KEEP_ALIVE: 'false' }).keepAlive, null);
  assert.deepEqual(parseConfig({ KEEP_ALIVE_URL: 'https://otra.test', RENDER_EXTERNAL_URL: 'https://radar.onrender.com', KEEP_ALIVE_MIN: '5' }).keepAlive, { url: 'https://otra.test', everyMin: 5 }, 'la explícita manda');
  assert.throws(() => parseConfig({ KEEP_ALIVE_URL: 'ftp://x' }), /KEEP_ALIVE_URL debe ser una dirección http/);
  assert.throws(() => parseConfig({ KEEP_ALIVE_MIN: '15' }), /KEEP_ALIVE_MIN debe ser un número entre 1 y 14/, 'a los 15 minutos Render duerme el servicio');
  assert.equal(parseConfig({}).rebuildCandles, 120);
  assert.throws(() => parseConfig({ REBUILD_CANDLES: '0' }), /REBUILD_CANDLES/);
});

test('el servidor arranca el mantener despierto con su configuración y lo para al cerrar', async () => {
  const t = manualTimers();
  const pinged = [];
  const series = regimeSeries(1300, Date.UTC(2026, 10, 26, 12) / 1000, { seed: 13 });
  const config = testConfig({ SYMBOLS: 'AAAUSDT', KEEP_ALIVE_URL: 'https://radar.test', KEEP_ALIVE_MIN: '7' });
  const app = createApp(config, {
    source: scriptedSource({ AAAUSDT: series }),
    now: () => nowAt(series, 1130),
    log: () => {},
    keepAliveDeps: { setTimer: t.setTimer, clearTimer: t.clearTimer, fetchImpl: async (u) => (pinged.push(u), res(200)) },
  });
  await app.start();
  await app.watcher.chain;
  assert.equal(t.ms, 7 * 60 * 1000);
  await t.fn();
  assert.deepEqual(pinged, ['https://radar.test/health']);
  await app.stop();
  assert.equal(t.cleared, true);
});
