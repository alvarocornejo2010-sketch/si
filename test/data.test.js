const test = require('node:test');
const assert = require('node:assert/strict');
const MD = require('../js/data.js');

// Formato real de /api/v3/klines de Binance: arrays de 12 campos, precios como texto.
const row = (t, o, h, l, c, v, closeT) => [t, String(o), String(h), String(l), String(c), String(v), closeT, '0', 10, '0', '0', '0'];

test('parseKlines: convierte el formato de Binance y marca la vela abierta', () => {
  const now = 1_700_003_600_000;
  const rows = [
    row(1_700_000_000_000, 100, 110, 95, 105, 12.5, 1_700_003_599_999),
    row(1_700_003_600_000, 105, 106, 104, 105.5, 3, 1_700_007_199_999),
  ];
  const [a, b] = MD.parseKlines(rows, now);
  assert.deepEqual(a, { time: 1_700_000_000, open: 100, high: 110, low: 95, close: 105, volume: 12.5, closed: true });
  assert.equal(b.closed, false);
  assert.equal(typeof b.close, 'number');
});

test('mergeCandles: reemplaza la vela abierta y añade las nuevas', () => {
  const base = [
    { time: 1, close: 10, closed: true },
    { time: 2, close: 11, closed: false },
  ];
  const merged = MD.mergeCandles(base, [
    { time: 2, close: 12, closed: true },
    { time: 3, close: 13, closed: false },
  ]);
  assert.deepEqual(merged.map((c) => [c.time, c.close, c.closed]), [
    [1, 10, true],
    [2, 12, true],
    [3, 13, false],
  ]);
  assert.equal(base.length, 2, 'no modifica el array original');
});

test('fetchKlines: pasa al siguiente servidor si el primero falla y construye la URL esperada', async () => {
  const urls = [];
  const fetchStub = async (url) => {
    urls.push(url);
    if (url.startsWith(MD.HOSTS[0]) && urls.length <= 1) throw new TypeError('network down');
    return { ok: true, status: 200, json: async () => [row(1_700_000_000_000, 1, 2, 0.5, 1.5, 9, 1_700_003_599_999)] };
  };
  const out = await MD.fetchKlines('BTCUSDT', '1h', 300, { fetch: fetchStub, now: 1_700_010_000_000 });
  assert.equal(out.length, 1);
  assert.equal(out[0].close, 1.5);
  assert.match(urls[0], /\/api\/v3\/klines\?symbol=BTCUSDT&interval=1h&limit=300$/);
  assert.ok(urls.length >= 2 && urls[1].split('/api')[0] !== urls[0].split('/api')[0]);
});

test('fetchKlines: un par inexistente (HTTP 400) no se reintenta en otros servidores', async () => {
  let calls = 0;
  const fetchStub = async () => {
    calls++;
    return { ok: false, status: 400, json: async () => ({ code: -1121, msg: 'Invalid symbol.' }) };
  };
  await assert.rejects(MD.fetchKlines('FAKEUSDT', '1h', 10, { fetch: fetchStub }), (e) => e.code === 'bad-symbol');
  assert.equal(calls, 1);
});

test('fetchKlines: si todos los servidores fallan informa de cada uno', async () => {
  const fetchStub = async () => ({ ok: false, status: 451, json: async () => ({}) });
  await assert.rejects(MD.fetchKlines('BTCUSDT', '1h', 10, { fetch: fetchStub }), (e) => {
    assert.equal(e.code, 'network');
    assert.equal(e.details.length, MD.HOSTS.length);
    return true;
  });
});

test('fetchKlines: rechaza símbolos e intervalos no válidos antes de llamar a la red', async () => {
  const fetchStub = async () => assert.fail('no debería llamar a la red');
  await assert.rejects(MD.fetchKlines('btc/usdt?x=1', '1h', 10, { fetch: fetchStub }), (e) => e.code === 'bad-symbol');
  await assert.rejects(MD.fetchKlines('BTCUSDT', '7m', 10, { fetch: fetchStub }));
});

test('demo: velas coherentes, espaciadas por intervalo y con la última abierta', () => {
  MD.resetDemo();
  const now = Date.UTC(2026, 10, 26, 12, 34, 0);
  const cs = MD.demoKlines('BTCUSDT', '1h', 500, now);
  assert.equal(cs.length, 500);
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    assert.ok(c.high >= Math.max(c.open, c.close) - 1e-9 && c.low <= Math.min(c.open, c.close) + 1e-9);
    assert.ok(c.volume > 0 && c.low > 0);
    if (i > 0) assert.equal(c.time - cs[i - 1].time, 3600);
  }
  assert.equal(cs[cs.length - 1].closed, false);
  assert.equal(cs[cs.length - 2].closed, true);
  assert.equal(cs[cs.length - 1].time, Math.floor(now / 1000 / 3600) * 3600);
});

test('demo: avanzar el reloj cierra la vela y abre la siguiente sin cambiar el pasado', () => {
  MD.resetDemo();
  const t0 = Date.UTC(2026, 10, 26, 12, 10, 0);
  const before = MD.demoKlines('ETHUSDT', '1h', 400, t0);
  const after = MD.demoKlines('ETHUSDT', '1h', 400, t0 + 3600_000);
  const lastBefore = before[before.length - 1];
  const sameCandle = after.find((c) => c.time === lastBefore.time);
  assert.equal(sameCandle.closed, true);
  assert.equal(after[after.length - 1].time, lastBefore.time + 3600);
  const i = after.findIndex((c) => c.time === before[10].time);
  assert.equal(after[i].close, before[10].close, 'el histórico cerrado no cambia');
});

test('fetchHistory: encadena peticiones hacia atrás y devuelve las velas en orden y sin duplicados', async () => {
  const sec = 3600;
  const total = 2500;
  const base = Math.ceil(1_700_000_000 / sec) * sec; // inicio de la serie, alineado a la cuadrícula horaria
  const lastOpen = base + (total - 1) * sec;
  const calls = [];
  const fetchStub = async (url) => {
    const u = new URL(url);
    calls.push({ limit: +u.searchParams.get('limit'), endTime: u.searchParams.get('endTime') });
    const limit = +u.searchParams.get('limit');
    const endMs = u.searchParams.get('endTime') ? +u.searchParams.get('endTime') : (lastOpen + sec) * 1000 - 1;
    const rows = [];
    for (let k = limit - 1; k >= 0; k--) {
      // vela que termina como mucho en endMs
      const open = Math.floor((endMs + 1) / 1000 / sec) * sec - (k + 1) * sec;
      if (open < base) continue;
      rows.push([open * 1000, '1', '2', '0.5', '1.5', '10', (open + sec) * 1000 - 1, '0', 1, '0', '0', '0']);
    }
    return { ok: true, status: 200, json: async () => rows };
  };
  const out = await MD.fetchHistory('BTCUSDT', '1h', total, { fetch: fetchStub, now: (lastOpen + sec) * 1000 });
  assert.equal(out.length, total);
  assert.ok(calls.length >= 3 && calls[0].endTime === null && calls[1].endTime !== null);
  for (let i = 1; i < out.length; i++) assert.equal(out[i].time - out[i - 1].time, sec, 'hueco o duplicado en la posición ' + i);
  assert.equal(out[out.length - 1].time, lastOpen);
});

test('fetchHistory: si el exchange no tiene tanto historial devuelve lo que haya', async () => {
  const fetchStub = async () => ({ ok: true, status: 200, json: async () => [row(1_700_000_000_000, 1, 2, 1, 1.5, 1, 1_700_003_599_999)] });
  const out = await MD.fetchHistory('BTCUSDT', '1h', 5000, { fetch: fetchStub });
  assert.equal(out.length, 1);
});
