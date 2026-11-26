const test = require('node:test');
const assert = require('node:assert/strict');
const Strategy = require('../js/strategy.js');
const Features = require('../js/features.js');
const { trendCandles, flat } = require('./helpers.js');

const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} no está cerca de ${b} (±${tol})`);

test('features: el vector tiene un valor por nombre y todos son finitos', () => {
  const cs = trendCandles(400, { drift: 0.0005, noise: 0.015, seed: 3 });
  const ind = Strategy.indicators(cs);
  let n = 0;
  for (let i = 0; i < cs.length; i++) {
    const f = Features.featuresAt(ind, cs, i);
    if (!f) continue;
    n++;
    assert.equal(f.length, Features.NAMES.length);
    assert.ok(f.every(Number.isFinite));
  }
  assert.ok(n > 150, `solo ${n} vectores`);
  assert.equal(new Set(Features.NAMES).size, Features.NAMES.length, 'nombres duplicados');
});

test('features: sin datos suficientes devuelve null en lugar de inventar valores', () => {
  const cs = trendCandles(400, { seed: 4 });
  const ind = Strategy.indicators(cs);
  assert.equal(Features.featuresAt(ind, cs, 10), null);
  assert.equal(Features.featuresAt(ind, cs, 100), null, 'la EMA200 aún no existe');
  assert.ok(Features.featuresAt(ind, cs, 300));
});

test('features: no miran al futuro (con menos velas dan lo mismo)', () => {
  const cs = trendCandles(450, { drift: 0.0003, noise: 0.015, seed: 8 });
  const cut = 350;
  const full = Strategy.indicators(cs);
  const part = Strategy.indicators(cs.slice(0, cut));
  for (let i = 250; i < cut; i++) {
    const a = Features.featuresAt(full, cs, i);
    const b = Features.featuresAt(part, cs.slice(0, cut), i);
    a.forEach((v, k) => near(v, b[k], 1e-9));
  }
});

test('features: no dependen de la escala del precio (BTC y DOGE se ven igual)', () => {
  const cs = trendCandles(400, { drift: 0.0004, noise: 0.012, seed: 12, start: 100 });
  const big = cs.map((c) => ({ ...c, open: c.open * 1000, high: c.high * 1000, low: c.low * 1000, close: c.close * 1000 }));
  const i = 380;
  const a = Features.featuresAt(Strategy.indicators(cs), cs, i);
  const b = Features.featuresAt(Strategy.indicators(big), big, i);
  a.forEach((v, k) => near(v, b[k], 1e-7));
});

test('features: la hora y el día se codifican en círculo (UTC)', () => {
  const cs = trendCandles(300, { seed: 5 });
  cs[290].time = Date.UTC(2026, 10, 23, 6, 0, 0) / 1000; // lunes 06:00 UTC
  const f = Features.featuresAt(Strategy.indicators(cs), cs, 290);
  const get = (name) => f[Features.NAMES.indexOf(name)];
  near(get('hour_sin'), 1, 1e-9); // 6 h = cuarto de día
  near(get('hour_cos'), 0, 1e-9);
  near(get('dow_sin'), Math.sin((2 * Math.PI) / 7), 1e-9);
});

// ─────────────────────────── etiquetas ───────────────────────────

const series = (n = 260) => Array.from({ length: n }, (_, i) => flat(i, 100, 1));
const labelAt = (cs, i, opts) => Features.tripleBarrier(cs, Strategy.indicators(cs), i, opts);

test('tripleBarrier: objetivo antes que stop = etiqueta 1 y +2R', () => {
  const cs = series();
  cs[210] = { ...cs[210], high: 107, low: 100, close: 106 }; // objetivo 106, stop 97
  const l = labelAt(cs, 205, { horizon: 20 });
  assert.deepEqual([l.label, l.outcome, l.bars], [1, 'target', 5]);
  near(l.r, 2);
});

test('tripleBarrier: stop primero = etiqueta 0 y -1R; si caben ambos en una vela, gana el stop', () => {
  const cs = series();
  cs[210] = { ...cs[210], high: 101, low: 96, close: 98 };
  const a = labelAt(cs, 205, { horizon: 20 });
  assert.deepEqual([a.label, a.outcome], [0, 'stop']);
  near(a.r, -1);
  cs[210] = { ...cs[210], high: 110, low: 90, close: 100 };
  assert.equal(labelAt(cs, 205, { horizon: 20 }).outcome, 'stop');
});

test('tripleBarrier: hueco a la baja = pérdida mayor que 1R; sin toques = timeout', () => {
  const cs = series();
  cs[210] = { time: cs[210].time, open: 90, high: 91, low: 89, close: 90, volume: 100, closed: true };
  assert.ok(labelAt(cs, 205, { horizon: 20 }).r < -1);
  const quiet = labelAt(series(), 205, { horizon: 20 });
  assert.deepEqual([quiet.label, quiet.outcome], [0, 'timeout']);
  near(quiet.r, 0);
});

test('tripleBarrier: sin suficiente futuro no etiqueta (null)', () => {
  const cs = series(260);
  assert.equal(labelAt(cs, 250, { horizon: 20 }), null);
  assert.ok(labelAt(cs, 239, { horizon: 20 }));
});

test('tripleBarrier: la etiqueta coincide con el resultado que daría el simulador', () => {
  const cs = series();
  cs[210] = { ...cs[210], high: 107, low: 100, close: 106 };
  const bt = Strategy.backtest(cs, {
    enterScore: -100, requireMajorTrend: false, rsiOverbought: 1000, maxExtensionAtr: 1e9,
    exitScore: -101, feePct: 0, slippagePct: 0,
  });
  const l = labelAt(cs, bt.trades[0].entryIdx - 1, { horizon: 40 });
  near(l.r, bt.trades[0].r, 1e-9);
});

// ─────────────────────────── dataset ───────────────────────────

test('buildDataset: filas con features, etiqueta y configuración; CSV bien formado', () => {
  const cs = trendCandles(700, { drift: 0.0004, noise: 0.015, seed: 21 });
  const ds = Features.buildDataset(cs, { horizon: 24 });
  assert.equal(ds.featuresVersion, Features.VERSION);
  assert.deepEqual(ds.label, { stopAtr: 1.5, targetAtr: 3, horizon: 24 });
  assert.ok(ds.rows.length > 300);
  assert.ok(ds.rows.every((r) => r.features.length === Features.NAMES.length && (r.label === 0 || r.label === 1)));
  for (let k = 1; k < ds.rows.length; k++) assert.ok(ds.rows[k].time > ds.rows[k - 1].time);
  // Las últimas `horizon` velas no se pueden etiquetar y no aparecen.
  assert.ok(ds.rows[ds.rows.length - 1].time <= cs[cs.length - 1 - 24].time);
  const csv = Features.toCSV(ds).trim().split('\n');
  assert.equal(csv.length, ds.rows.length + 1);
  assert.equal(csv[0].split(',').length, 2 + Features.NAMES.length + 3);
  assert.equal(csv[1].split(',').length, csv[0].split(',').length);
});

test('buildDataset: ignora la vela que aún se está formando', () => {
  const cs = trendCandles(400, { seed: 2 });
  const open = cs.map((c, i) => (i === cs.length - 1 ? { ...c, closed: false } : c));
  assert.equal(Features.buildDataset(open, { horizon: 10 }).rows.length, Features.buildDataset(cs.slice(0, -1), { horizon: 10 }).rows.length);
});
