const test = require('node:test');
const assert = require('node:assert/strict');
const Strategy = require('../js/strategy.js');
const { trendCandles, flat } = require('./helpers.js');

const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} no está cerca de ${b} (±${tol})`);

// Configuración que fuerza ENTRAR en todas las velas para aislar la contabilidad del backtest.
const ALWAYS = {
  enterScore: -100,
  requireMajorTrend: false,
  rsiOverbought: 1000,
  maxExtensionAtr: 1e9,
  exitScore: -101, // nunca sale por señal
  feePct: 0,
  slippagePct: 0,
  riskPct: 1,
  atrStop: 1.5,
  atrTarget: 3,
};

// ─────────────────────────── puntuación y señales ───────────────────────────

test('un mercado bajista da puntuación negativa, señal EVITAR y nunca ENTRAR', () => {
  const cs = trendCandles(400, { drift: -0.004, noise: 0.01, seed: 3 });
  const a = Strategy.analyze(cs);
  assert.ok(a.score < 0, `score=${a.score}`);
  assert.equal(a.signal, 'EVITAR');
  assert.ok(a.blockers.some((b) => b.includes('media de 200')));
});

test('un mercado alcista sostenido puntúa alto en tendencia', () => {
  const cs = trendCandles(400, { drift: 0.002, noise: 0.012, seed: 5 });
  const a = Strategy.analyze(cs);
  const byId = Object.fromEntries(a.factors.map((f) => [f.id, f]));
  assert.ok(byId.trend200.points > 0);
  assert.ok(byId.trendMid.points > 0);
  assert.ok(a.score > 0);
});

test('con la media de 200 como filtro, bajo ella nunca se entra aunque se fuerce el umbral', () => {
  const cs = trendCandles(400, { drift: -0.002, noise: 0.012, seed: 11 });
  const ind = Strategy.indicators(cs);
  for (let i = 0; i < cs.length; i++) {
    const s = Strategy.scoreAt(ind, cs, i, { enterScore: -100 });
    if (s && cs[i].close <= ind.ema200[i]) assert.notEqual(s.signal, 'ENTRAR');
  }
});

test('la puntuación está acotada y los factores suman la puntuación bruta', () => {
  const cs = trendCandles(500, { drift: 0.0003, noise: 0.02, seed: 21 });
  const ind = Strategy.indicators(cs);
  let seen = 0;
  for (let i = 0; i < cs.length; i++) {
    const s = Strategy.scoreAt(ind, cs, i);
    if (!s) continue;
    seen++;
    assert.ok(s.score >= -100 && s.score <= 100);
    assert.equal(
      s.factors.reduce((t, f) => t + f.points, 0),
      s.raw
    );
    assert.equal(s.plan.stop < s.plan.entry && s.plan.entry < s.plan.target, true);
    near(s.plan.rr, 2);
  }
  assert.ok(seen > 200);
});

test('scoreAt no mira al futuro: añadir velas no cambia la señal de una vela pasada', () => {
  const cs = trendCandles(450, { drift: 0.0004, noise: 0.015, seed: 8 });
  const full = Strategy.indicators(cs);
  const cut = 350;
  const part = Strategy.indicators(cs.slice(0, cut));
  for (let i = 250; i < cut; i++) {
    const a = Strategy.scoreAt(full, cs, i);
    const b = Strategy.scoreAt(part, cs.slice(0, cut), i);
    assert.equal(a.score, b.score);
    assert.equal(a.signal, b.signal);
  }
});

test('analyze usa la última vela CERRADA e ignora la que sigue formándose', () => {
  const cs = trendCandles(400, { drift: 0.001, seed: 4 });
  cs[cs.length - 1].closed = false;
  const a = Strategy.analyze(cs);
  assert.equal(a.index, cs.length - 2);
  assert.equal(a.time, cs[cs.length - 2].time);
});

test('analyze informa de cuántas velas lleva activa la señal', () => {
  const cs = trendCandles(500, { drift: 0.0004, noise: 0.015, seed: 17 });
  const ind = Strategy.indicators(cs);
  const a = Strategy.analyze(cs);
  let streak = 0;
  for (let i = a.index; i >= 0; i--) {
    const s = Strategy.scoreAt(ind, cs, i);
    if (!s || s.signal !== a.signal) break;
    streak++;
  }
  assert.equal(a.age, streak);
  assert.ok(a.age >= 1);
});

test('con pocas velas devuelve datos insuficientes en lugar de inventar una señal', () => {
  assert.equal(Strategy.analyze(trendCandles(120)).insufficient, true);
  assert.equal(Strategy.analyze([]).insufficient, true);
});

test('el mercado lateral reduce la puntuación', () => {
  const cs = trendCandles(400, { drift: 0.0006, noise: 0.012, seed: 14 });
  const ind = Strategy.indicators(cs);
  const i = cs.length - 1;
  const base = Strategy.scoreAt(ind, cs, i, { adxMin: 0 });
  const side = Strategy.scoreAt(ind, cs, i, { adxMin: 101 });
  assert.equal(base.trending, true);
  assert.equal(side.trending, false);
  assert.equal(side.score, Math.round(base.raw * 0.6));
});

// ─────────────────────────── tamaño de posición ───────────────────────────

test('positionSize: arriesga exactamente el % del capital', () => {
  const p = Strategy.positionSize({ capital: 10000, riskPct: 1, entry: 100, stop: 95 });
  near(p.plannedRisk, 100);
  near(p.qty, 20);
  near(p.actualRisk, 100);
  assert.equal(p.capped, false);
});

test('positionSize: sin apalancamiento, se limita al capital', () => {
  const p = Strategy.positionSize({ capital: 1000, riskPct: 2, entry: 100, stop: 99 });
  assert.equal(p.capped, true);
  near(p.notional, 1000);
  near(p.pctOfCapital, 100);
  assert.ok(p.actualRisk < p.plannedRisk);
});

test('positionSize: datos inválidos devuelven null', () => {
  assert.equal(Strategy.positionSize({ capital: 0, riskPct: 1, entry: 100, stop: 95 }), null);
  assert.equal(Strategy.positionSize({ capital: 1000, riskPct: 1, entry: 100, stop: 100 }), null);
  assert.equal(Strategy.positionSize({ capital: 1000, riskPct: 1, entry: 100, stop: 110 }), null);
});

test('makePlan: stop y objetivo a distancia fija en ATR del precio dado', () => {
  const p = Strategy.makePlan(200, 4, { atrStop: 1.5, atrTarget: 3 });
  near(p.stop, 194);
  near(p.target, 212);
  near(p.rr, 2);
  near(p.stopPct, 3);
  near(p.targetPct, 6);
  // El plan del análisis es el mismo cálculo aplicado al cierre de la vela analizada.
  const a = Strategy.analyze(trendCandles(400, { drift: 0.001, seed: 6 }));
  const q = Strategy.makePlan(a.price, a.values.atr);
  near(q.stop, a.plan.stop);
  near(q.target, a.plan.target);
});

// ─────────────────────────── avisos ───────────────────────────

test('transition: la primera lectura solo fija la referencia y no avisa', () => {
  const r = Strategy.transition(null, { signal: 'ENTRAR', score: 60, time: 1 });
  assert.equal(r.event, null);
  assert.equal(r.state.inPos, true);
});

test('transition: avisa de entrada, de salida con histéresis y de evitar', () => {
  let st = Strategy.transition(null, { signal: 'ESPERAR', score: 20, time: 1 }).state;
  let r = Strategy.transition(st, { signal: 'ENTRAR', score: 50, time: 2 });
  assert.equal(r.event, 'entry');
  st = r.state;

  // Baja a ESPERAR pero sigue por encima del umbral de salida: sin aviso (evita ruido).
  r = Strategy.transition(st, { signal: 'ESPERAR', score: 30, time: 3 });
  assert.equal(r.event, null);
  assert.equal(r.state.inPos, true);
  st = r.state;

  r = Strategy.transition(st, { signal: 'ESPERAR', score: 5, time: 4 });
  assert.equal(r.event, 'exit');
  assert.equal(r.state.inPos, false);
  st = r.state;

  r = Strategy.transition(st, { signal: 'EVITAR', score: -40, time: 5 });
  assert.equal(r.event, 'avoid');
  st = r.state;

  // Sigue en EVITAR: no repite el aviso.
  r = Strategy.transition(st, { signal: 'EVITAR', score: -45, time: 6 });
  assert.equal(r.event, null);
});

test('transition: la misma vela no dispara avisos dos veces', () => {
  const st = { inPos: false, signal: 'ESPERAR', time: 7 };
  const r = Strategy.transition(st, { signal: 'ENTRAR', score: 60, time: 7 });
  assert.equal(r.event, null);
});

// ─────────────────────────── backtest ───────────────────────────

function flatSeries(n) {
  return Array.from({ length: n }, (_, i) => flat(i, 100, 1));
}

test('backtest: objetivo alcanzado = +2R exactos y +2% del capital (sin comisiones)', () => {
  const cs = flatSeries(260);
  cs[230] = { ...cs[230], high: 107, low: 100, close: 106 }; // toca el objetivo (106) sin tocar el stop (97)
  const bt = Strategy.backtest(cs, ALWAYS);
  const t = bt.trades[0];
  assert.equal(t.reason, 'objetivo');
  near(t.entryPrice, 100);
  near(t.stop, 97);
  near(t.target, 106);
  near(t.exitPrice, 106);
  near(t.r, 2, 1e-9);
  near(t.pnl, 0.02, 1e-9);
});

test('backtest: stop alcanzado = -1R y -1% del capital', () => {
  const cs = flatSeries(260);
  cs[230] = { ...cs[230], high: 101, low: 96, close: 98 };
  const t = Strategy.backtest(cs, ALWAYS).trades[0];
  assert.equal(t.reason, 'stop');
  near(t.exitPrice, 97);
  near(t.r, -1, 1e-9);
  near(t.pnl, -0.01, 1e-9);
});

test('backtest: si stop y objetivo caben en la misma vela, se asume que salta el stop', () => {
  const cs = flatSeries(260);
  cs[230] = { ...cs[230], high: 110, low: 90, close: 100 };
  const t = Strategy.backtest(cs, ALWAYS).trades[0];
  assert.equal(t.reason, 'stop');
});

test('backtest: un hueco a la baja ejecuta el stop al precio de apertura (peor que el stop)', () => {
  const cs = flatSeries(260);
  cs[230] = { time: cs[230].time, open: 90, high: 91, low: 89, close: 90, volume: 100, closed: true };
  const t = Strategy.backtest(cs, ALWAYS).trades[0];
  assert.equal(t.reason, 'stop');
  near(t.exitPrice, 90);
  assert.ok(t.r < -1);
});

test('backtest: la entrada es a la APERTURA de la vela siguiente a la señal, con deslizamiento y comisión', () => {
  const cs = flatSeries(260);
  cs[230] = { ...cs[230], high: 107, low: 100, close: 106 };
  const bt = Strategy.backtest(cs, { ...ALWAYS, feePct: 0.1, slippagePct: 0.05 });
  const t = bt.trades[0];
  near(t.entryPrice, 100 * 1.0005, 1e-9);
  // Con costes, el resultado es peor que +2R.
  assert.ok(t.r < 2 && t.r > 1.5, `r=${t.r}`);
  // Entra después de la primera vela evaluable, nunca en la misma.
  assert.ok(t.entryIdx > 199);
});

test('backtest: la posición abierta al final se marca como abierta', () => {
  const cs = flatSeries(260);
  const bt = Strategy.backtest(cs, ALWAYS);
  const last = bt.trades[bt.trades.length - 1];
  assert.equal(last.open, true);
  assert.equal(last.reason, 'abierta');
});

test('backtest: coherencia en una serie aleatoria (capital = 1 + suma de pnl, sin solapes)', () => {
  const cs = trendCandles(1000, { drift: 0.0002, noise: 0.015, seed: 31 });
  const bt = Strategy.backtest(cs);
  const s = bt.stats;
  assert.ok(s.trades > 0, 'debería haber operaciones');
  const sumPnl = bt.trades.reduce((t, x) => t + x.pnl, 0);
  near(s.totalReturnPct, sumPnl * 100, 1e-6);
  for (let k = 0; k < bt.trades.length; k++) {
    const t = bt.trades[k];
    assert.ok(t.exitIdx >= t.entryIdx);
    if (k > 0) assert.ok(t.entryIdx >= bt.trades[k - 1].exitIdx, 'operaciones solapadas');
  }
  assert.ok(s.maxDrawdownPct >= 0 && s.maxDrawdownPct < 100);
  assert.ok(s.exposurePct >= 0 && s.exposurePct <= 100);
  assert.equal(s.wins + s.losses, s.trades);
  assert.equal(bt.equityCurve.length, s.bars);
});

test('backtest: ignora la vela que aún no cerró y avisa si no hay datos suficientes', () => {
  const cs = trendCandles(400, { seed: 2 });
  const withOpen = cs.map((c, i) => (i === cs.length - 1 ? { ...c, closed: false } : c));
  const a = Strategy.backtest(withOpen);
  const b = Strategy.backtest(cs.slice(0, -1));
  assert.deepEqual(a.stats, b.stats);
  assert.equal(Strategy.backtest(trendCandles(100)).insufficient, true);
});
