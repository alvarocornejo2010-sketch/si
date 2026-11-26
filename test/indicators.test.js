const test = require('node:test');
const assert = require('node:assert/strict');
const { TA, trendCandles } = require('./helpers.js');

const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} no está cerca de ${b} (±${tol})`);

test('sma: media simple y NaN al inicio', () => {
  const out = TA.sma([1, 2, 3, 4, 5], 3);
  assert.ok(Number.isNaN(out[0]) && Number.isNaN(out[1]));
  assert.deepEqual(out.slice(2), [2, 3, 4]);
});

test('ema: se inicia con la SMA y sigue la recurrencia', () => {
  const v = [10, 11, 12, 13, 14, 15, 16];
  const out = TA.ema(v, 3);
  near(out[2], 11); // SMA(10,11,12)
  const k = 2 / 4;
  near(out[3], 13 * k + 11 * (1 - k));
  near(out[4], 14 * k + out[3] * (1 - k));
  assert.ok(Number.isNaN(out[1]));
});

test('ema: ignora NaN iniciales (sirve para suavizar el MACD)', () => {
  const out = TA.ema([NaN, NaN, 10, 11, 12, 13], 3);
  assert.ok(Number.isNaN(out[3]));
  near(out[4], 11);
});

test('rsi: coincide con el cálculo de Wilder hecho aparte a mano', () => {
  // Valores esperados calculados de forma independiente (Python, desde la definición:
  // media simple de las primeras 14 variaciones y luego suavizado de Wilder).
  const closes = [
    44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.0,
    46.03, 46.41, 46.22, 45.64,
  ];
  const out = TA.rsi(closes, 14);
  const expected = [70.46, 66.25, 66.48, 69.35, 66.29, 57.92];
  expected.forEach((e, k) => near(out[14 + k], e, 0.006));
  assert.ok(Number.isNaN(out[13]));
});

test('rsi: solo subidas = 100, serie plana = 50', () => {
  const up = Array.from({ length: 30 }, (_, i) => 100 + i);
  assert.equal(TA.rsi(up, 14)[29], 100);
  assert.equal(TA.rsi(new Array(30).fill(5), 14)[29], 50);
});

test('macd: histograma = línea - señal y primer valor válido en la posición 33', () => {
  const closes = trendCandles(120, { drift: 0.002, noise: 0.01 }).map((c) => c.close);
  const m = TA.macd(closes);
  assert.ok(Number.isNaN(m.hist[32]));
  assert.ok(!Number.isNaN(m.hist[33]));
  for (let i = 33; i < closes.length; i++) near(m.hist[i], m.line[i] - m.signal[i], 1e-12);
});

test('bollinger: serie constante sin ancho; desviación conocida en 1..20', () => {
  const flat = TA.bollinger(new Array(25).fill(7), 20, 2);
  near(flat.upper[24], 7);
  near(flat.lower[24], 7);
  near(flat.pctB[24], 0.5);
  const seq = TA.bollinger(Array.from({ length: 20 }, (_, i) => i + 1), 20, 2);
  const sd = Math.sqrt((20 * 20 - 1) / 12); // desviación poblacional de 1..20
  near(seq.upper[19], 10.5 + 2 * sd, 1e-9);
  near(seq.lower[19], 10.5 - 2 * sd, 1e-9);
});

test('atr: velas de rango constante dan ATR igual al rango', () => {
  const n = 40;
  const high = new Array(n).fill(101);
  const low = new Array(n).fill(99);
  const close = new Array(n).fill(100);
  const out = TA.atr(high, low, close, 14);
  assert.ok(Number.isNaN(out[13]));
  near(out[14], 2);
  near(out[39], 2);
});

test('adx: tendencia limpia da ADX alto y +DI > -DI; siempre entre 0 y 100', () => {
  const up = trendCandles(120, { drift: 0.01, noise: 0.002 });
  const a = TA.adx(up.map((c) => c.high), up.map((c) => c.low), up.map((c) => c.close), 14);
  const last = up.length - 1;
  assert.ok(a.adx[last] > 40, `ADX=${a.adx[last]}`);
  assert.ok(a.plusDI[last] > a.minusDI[last]);

  const rw = trendCandles(300, { drift: 0, noise: 0.02, seed: 9 });
  const b = TA.adx(rw.map((c) => c.high), rw.map((c) => c.low), rw.map((c) => c.close), 14);
  for (const v of b.adx) if (!Number.isNaN(v)) assert.ok(v >= 0 && v <= 100);
});

test('ningún indicador mira al futuro: calcular con menos datos da lo mismo', () => {
  const cs = trendCandles(400, { drift: 0.0005, noise: 0.015, seed: 7 });
  const h = cs.map((c) => c.high);
  const l = cs.map((c) => c.low);
  const c = cs.map((x) => x.close);
  const cut = 300;
  const same = (full, part, name) => {
    for (let i = 0; i < cut; i++) {
      if (Number.isNaN(full[i]) && Number.isNaN(part[i])) continue;
      near(full[i], part[i], 1e-9);
    }
    assert.ok(true, name);
  };
  same(TA.ema(c, 50), TA.ema(c.slice(0, cut), 50), 'ema');
  same(TA.rsi(c, 14), TA.rsi(c.slice(0, cut), 14), 'rsi');
  same(TA.macd(c).hist, TA.macd(c.slice(0, cut)).hist, 'macd');
  same(TA.bollinger(c).pctB, TA.bollinger(c.slice(0, cut)).pctB, 'bollinger');
  same(TA.atr(h, l, c), TA.atr(h.slice(0, cut), l.slice(0, cut), c.slice(0, cut)), 'atr');
  same(TA.adx(h, l, c).adx, TA.adx(h.slice(0, cut), l.slice(0, cut), c.slice(0, cut)).adx, 'adx');
});
