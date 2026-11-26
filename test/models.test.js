const test = require('node:test');
const assert = require('node:assert/strict');
const Strategy = require('../js/strategy.js');
const Features = require('../js/features.js');
const Models = require('../js/models.js');
const { trendCandles } = require('./helpers.js');

const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} no está cerca de ${b} (±${tol})`);
const candles = () => trendCandles(500, { drift: 0.0004, noise: 0.015, seed: 17 });

const local = (id, score, confidence = 0.5, extra = {}) => ({
  id, name: id, version: '1', kind: 'local', minCandles: 210, predict: () => ({ score, confidence }), ...extra,
});

function registryWith(...entries) {
  const reg = Models.createRegistry();
  entries.forEach(([m, opts]) => reg.register(m, opts));
  return reg;
}

// ─────────────────────────── opiniones y consenso ───────────────────────────

test('validateOpinion: acota la puntuación y la confianza, y descarta basura', () => {
  const o = Models.validateOpinion({ score: 250, confidence: 3, reasons: [{ label: 'a', detail: 'b' }, null, {}] });
  assert.equal(o.score, 100);
  assert.equal(o.confidence, 1);
  assert.deepEqual(o.reasons, [{ label: 'a', detail: 'b' }]);
  assert.equal(Models.validateOpinion({ score: -5 }).confidence, 0.5);
  assert.throws(() => Models.validateOpinion({ score: 'abc' }));
  assert.throws(() => Models.validateOpinion({ score: NaN }));
  assert.throws(() => Models.validateOpinion(null));
});

test('combine: media ponderada por peso y confianza; cuenta cuántos coinciden', () => {
  const op = (score, confidence, weight = 1) => ({ status: 'ok', score, confidence, weight });
  const r = Models.combine([op(80, 1), op(20, 1), op(-40, 0.5, 2)]);
  // (80*1 + 20*1 + -40*1) / (1+1+1) = 20
  near(r.score, 20);
  assert.equal(r.total, 3);
  assert.equal(r.agree, 2);
  near(Models.combine([op(50, 0.2, 3)]).score, 50, 1e-9);
  assert.equal(Models.combine([]), null);
  assert.equal(Models.combine([{ status: 'error', weight: 1 }]), null);
  assert.equal(Models.combine([op(70, 0)]).score, 0, 'sin confianza no hay opinión que contar');
});

test('combine: un modelo con más confianza pesa más', () => {
  const op = (score, confidence) => ({ status: 'ok', score, confidence, weight: 1 });
  const r = Models.combine([op(100, 0.9), op(-100, 0.1)]);
  near(r.score, 80);
});

// ─────────────────────────── regresión: solo reglas = comportamiento anterior ───────────────────────────

test('con solo el modelo de reglas el resultado es idéntico al de Strategy.analyze', async () => {
  const cs = candles();
  const reg = registryWith([Models.rulesModel]);
  const a = await Models.analyze(reg, { symbol: 'X', interval: '1h', candles: cs, cfg: {}, cache: new Map() });
  const b = Strategy.analyze(cs, {});
  assert.equal(a.score, b.score);
  assert.equal(a.signal, b.signal);
  assert.equal(a.summary, b.summary);
  assert.equal(a.age, b.age);
  assert.deepEqual(a.blockers, b.blockers);
  assert.equal(a.models.length, 1);
  assert.equal(a.ensemble.total, 1);
});

test('el simulador con solo reglas da lo mismo que sin puntuador propio', () => {
  const cs = trendCandles(900, { drift: 0.0002, noise: 0.015, seed: 31 });
  const reg = registryWith([Models.rulesModel]);
  const a = Strategy.backtest(cs, {}, { scorer: Models.syncScorer(reg) });
  const b = Strategy.backtest(cs, {});
  assert.deepEqual(a.stats, b.stats);
});

// ─────────────────────────── varios modelos y filtros de riesgo ───────────────────────────

test('un segundo modelo mueve el consenso', async () => {
  const cs = candles();
  const only = await Models.analyze(registryWith([Models.rulesModel]), { symbol: 'X', interval: '1h', candles: cs, cfg: {} });
  const both = await Models.analyze(registryWith([Models.rulesModel], [local('optimista', 100, 1)]), { symbol: 'X', interval: '1h', candles: cs, cfg: {} });
  assert.ok(both.score > only.score || only.score === 100);
  assert.equal(both.models.length, 2);
  assert.equal(both.ensemble.total, 2);
});

test('los filtros de riesgo vetan la entrada aunque los modelos digan 100', async () => {
  const cs = trendCandles(500, { drift: -0.003, noise: 0.012, seed: 3 }); // mercado bajista: precio bajo la EMA200
  const reg = registryWith([local('euforico', 100, 1)]); // sin reglas: solo el modelo euforico
  const a = await Models.analyze(reg, { symbol: 'X', interval: '1h', candles: cs, cfg: {} });
  assert.equal(a.score, 100);
  assert.notEqual(a.signal, 'ENTRAR');
  assert.ok(a.blockers.length > 0);
  assert.deepEqual(a.factors, [], 'sin el modelo de reglas no se muestran sus factores');
});

test('los modelos desactivados o con peso 0 no participan', async () => {
  const cs = candles();
  const reg = registryWith([Models.rulesModel], [local('apagado', 100, 1), { enabled: false }], [local('sinpeso', 100, 1), { weight: 0 }]);
  const a = await Models.analyze(reg, { symbol: 'X', interval: '1h', candles: cs, cfg: {} });
  assert.equal(a.models.length, 1);
});

// ─────────────────────────── fallos y tiempos ───────────────────────────

test('un modelo que falla se descarta sin romper el análisis', async () => {
  const cs = candles();
  const roto = local('roto', 0, 1, { predict: () => { throw new Error('boom'); } });
  const mudo = local('mudo', 0, 1, { predict: () => ({ score: 'no' }) });
  const reg = registryWith([Models.rulesModel], [roto], [mudo]);
  const a = await Models.analyze(reg, { symbol: 'X', interval: '1h', candles: cs, cfg: {} });
  const by = Object.fromEntries(a.models.map((m) => [m.id, m]));
  assert.equal(by.roto.status, 'error');
  assert.match(by.roto.error, /boom/);
  assert.equal(by.mudo.status, 'error');
  assert.equal(by.rules.status, 'ok');
  assert.equal(a.ensemble.total, 1);
  assert.equal(a.score, Strategy.analyze(cs, {}).score);
});

test('un modelo lento se corta por tiempo y se marca como tal', async () => {
  const cs = candles();
  const lento = local('lento', 100, 1, { predict: () => new Promise((r) => setTimeout(() => r({ score: 100 }), 300)) });
  const reg = registryWith([Models.rulesModel], [lento]);
  const t0 = Date.now();
  const a = await Models.analyze(reg, { symbol: 'X', interval: '1h', candles: cs, cfg: {}, timeoutMs: 40 });
  assert.ok(Date.now() - t0 < 250, 'no debe esperar al modelo lento');
  assert.equal(a.models.find((m) => m.id === 'lento').status, 'timeout');
});

test('si ningún modelo puede opinar no se inventa una señal', async () => {
  const cs = candles();
  const roto = local('roto', 0, 1, { predict: () => { throw new Error('x'); } });
  const a = await Models.analyze(registryWith([roto]), { symbol: 'X', interval: '1h', candles: cs, cfg: {} });
  assert.equal(a.noModels, true);
  assert.equal(a.signal, 'ESPERAR');
});

test('un modelo con pocas velas queda como "insufficient" y no cuenta', async () => {
  const cs = candles();
  const exigente = local('exigente', 100, 1, { minCandles: 99999 });
  const a = await Models.analyze(registryWith([Models.rulesModel], [exigente]), { symbol: 'X', interval: '1h', candles: cs, cfg: {} });
  assert.equal(a.models.find((m) => m.id === 'exigente').status, 'insufficient');
  assert.equal(a.ensemble.total, 1);
});

test('un modelo local asíncrono funciona en vivo pero el simulador lo rechaza con un mensaje claro', async () => {
  const cs = candles();
  const asincrono = local('async', 50, 1, { predict: async () => ({ score: 50, confidence: 1 }) });
  const reg = registryWith([Models.rulesModel], [asincrono]);
  const a = await Models.analyze(reg, { symbol: 'X', interval: '1h', candles: cs, cfg: {} });
  assert.equal(a.models.find((m) => m.id === 'async').status, 'ok');
  assert.throws(() => Strategy.backtest(trendCandles(900, { seed: 31 }), {}, { scorer: Models.syncScorer(reg) }), /asíncrono/);
});

// ─────────────────────────── modelo remoto ───────────────────────────

function fakeServer(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const out = await handler(url, init);
    return { ok: out.ok !== false, status: out.status || 200, json: async () => out.body };
  };
  return { fetchImpl, calls };
}

test('remoteModel: envía el contrato completo y acepta la respuesta', async () => {
  const cs = candles();
  const srv = fakeServer(() => ({ body: { score: 42, confidence: 0.7, reasons: [{ label: 'x', detail: 'y' }] } }));
  const remote = Models.remoteModel({ id: 'rem', name: 'Remoto', url: 'http://localhost:9999/', fetchImpl: srv.fetchImpl, windowCandles: 50 });
  const a = await Models.analyze(registryWith([remote]), { symbol: 'BTCUSDT', interval: '1h', candles: cs, cfg: {}, cache: new Map() });
  const op = a.models[0];
  assert.equal(op.status, 'ok');
  assert.equal(op.score, 42);
  assert.equal(op.kind, 'remote');
  assert.equal(srv.calls.length, 1);
  assert.equal(srv.calls[0].url, 'http://localhost:9999/predict');
  const body = JSON.parse(srv.calls[0].init.body);
  assert.equal(body.contract, Models.CONTRACT);
  assert.equal(body.symbol, 'BTCUSDT');
  assert.equal(body.featuresVersion, Features.VERSION);
  assert.deepEqual(body.featureNames, Features.NAMES);
  assert.equal(body.features.length, Features.NAMES.length);
  assert.equal(body.candles.length, 50);
  assert.equal(body.candles[49][0], body.time, 'la última vela enviada es la analizada');
});

test('remoteModel: no se vuelve a preguntar por la misma vela cerrada (caché)', async () => {
  const cs = candles();
  const srv = fakeServer(() => ({ body: { score: 10 } }));
  const remote = Models.remoteModel({ id: 'rem', url: 'http://x', fetchImpl: srv.fetchImpl });
  const reg = registryWith([remote]);
  const cache = new Map();
  const args = { symbol: 'BTCUSDT', interval: '1h', candles: cs, cfg: {}, cache };
  await Models.analyze(reg, args);
  const second = await Models.analyze(reg, args);
  assert.equal(srv.calls.length, 1);
  assert.equal(second.models[0].cached, true);
  // Una vela cerrada nueva sí se consulta.
  const more = trendCandles(501, { drift: 0.0004, noise: 0.015, seed: 17 });
  await Models.analyze(reg, { ...args, candles: more });
  assert.equal(srv.calls.length, 2);
  // Otro par también.
  await Models.analyze(reg, { ...args, symbol: 'ETHUSDT' });
  assert.equal(srv.calls.length, 3);
});

test('remoteModel: un servidor caído o que responde mal no rompe el análisis', async () => {
  const cs = candles();
  for (const handler of [() => ({ ok: false, status: 500, body: {} }), () => { throw new TypeError('Failed to fetch'); }, () => ({ body: { score: 'nada' } })]) {
    const srv = fakeServer(handler);
    const remote = Models.remoteModel({ id: 'rem', url: 'http://x', fetchImpl: srv.fetchImpl });
    const a = await Models.analyze(registryWith([Models.rulesModel], [remote]), { symbol: 'X', interval: '1h', candles: cs, cfg: {}, cache: new Map() });
    assert.equal(a.models.find((m) => m.id === 'rem').status, 'error');
    assert.equal(a.score, Strategy.analyze(cs, {}).score, 'el resultado es el de las reglas');
  }
});

test('remoteModel: un servidor que no contesta a tiempo se marca como timeout', async () => {
  const cs = candles();
  const srv = fakeServer(() => new Promise((r) => setTimeout(() => r({ body: { score: 1 } }), 300)));
  const remote = Models.remoteModel({ id: 'rem', url: 'http://x', fetchImpl: srv.fetchImpl, timeoutMs: 5000 });
  const a = await Models.analyze(registryWith([remote]), { symbol: 'X', interval: '1h', candles: cs, cfg: {}, timeoutMs: 40 });
  assert.equal(a.models[0].status, 'timeout');
});

test('remoteModel: valida la dirección y los modelos remotos no entran en el simulador', () => {
  assert.throws(() => Models.remoteModel({ id: 'x', url: 'ftp://nope' }), /http/);
  assert.throws(() => Models.remoteModel({ id: 'x', url: 'javascript:alert(1)' }), /http/);
  const remote = Models.remoteModel({ id: 'rem', url: 'http://x', fetchImpl: async () => ({}) });
  const reg = registryWith([Models.rulesModel], [remote]);
  const a = Strategy.backtest(trendCandles(900, { drift: 0.0002, noise: 0.015, seed: 31 }), {}, { scorer: Models.syncScorer(reg) });
  const b = Strategy.backtest(trendCandles(900, { drift: 0.0002, noise: 0.015, seed: 31 }), {});
  assert.deepEqual(a.stats, b.stats);
});

test('registro: exige id y predict, y permite cambiar peso y activación', () => {
  const reg = Models.createRegistry();
  assert.throws(() => reg.register({ id: 'x' }));
  reg.register(local('a', 10));
  reg.set('a', { weight: 2, enabled: false });
  assert.deepEqual([reg.get('a').weight, reg.get('a').enabled], [2, false]);
  reg.unregister('a');
  assert.equal(reg.list().length, 0);
});

test('remoteModel: el mensaje de error del servidor llega a la interfaz', async () => {
  const cs = candles();
  const srv = fakeServer(() => ({ ok: false, status: 400, body: { error: 'versión de features 7 no soportada' } }));
  const remote = Models.remoteModel({ id: 'rem', url: 'http://x', fetchImpl: srv.fetchImpl });
  const a = await Models.analyze(registryWith([Models.rulesModel], [remote]), { symbol: 'X', interval: '1h', candles: cs, cfg: {} });
  const op = a.models.find((m) => m.id === 'rem');
  assert.equal(op.status, 'error');
  assert.match(op.error, /HTTP 400: versión de features 7 no soportada/);
});

// ─────────────────────────── temporalidades ───────────────────────────

test('un modelo entrenado para una temporalidad no se aplica a otra', async () => {
  const cs = candles();
  const diario = local('diario', 100, 1, { intervals: ['1d'] });
  const reg = registryWith([Models.rulesModel], [diario]);
  const en1h = await Models.analyze(reg, { symbol: 'X', interval: '1h', candles: cs, cfg: {} });
  const m1h = en1h.models.find((m) => m.id === 'diario');
  assert.equal(m1h.status, 'not-applicable');
  assert.deepEqual(m1h.intervals, ['1d']);
  assert.equal(en1h.ensemble.total, 1, 'no cuenta en el consenso');
  assert.equal(en1h.score, Strategy.analyze(cs, {}).score);

  const en1d = await Models.analyze(reg, { symbol: 'X', interval: '1d', candles: cs, cfg: {} });
  assert.equal(en1d.models.find((m) => m.id === 'diario').status, 'ok');
  assert.equal(en1d.ensemble.total, 2);
});

test('un modelo remoto no recibe peticiones de una temporalidad que no le corresponde', async () => {
  const cs = candles();
  const srv = fakeServer(() => ({ body: { score: 50 } }));
  const remote = Models.remoteModel({ id: 'rem', url: 'http://x', fetchImpl: srv.fetchImpl, intervals: ['1h'] });
  const reg = registryWith([remote]);
  await Models.analyze(reg, { symbol: 'X', interval: '1d', candles: cs, cfg: {}, cache: new Map() });
  assert.equal(srv.calls.length, 0, 'no se llama al servidor');
  await Models.analyze(reg, { symbol: 'X', interval: '1h', candles: cs, cfg: {}, cache: new Map() });
  assert.equal(srv.calls.length, 1);
});

test('el simulador también respeta la temporalidad de los modelos locales', () => {
  const cs = trendCandles(900, { drift: 0.0002, noise: 0.015, seed: 31 });
  const euforico = local('euforico', 100, 1, { intervals: ['1d'] });
  const reg = registryWith([Models.rulesModel], [euforico]);
  const como1h = Strategy.backtest(cs, {}, { scorer: Models.syncScorer(reg, { interval: '1h' }) });
  const solo = Strategy.backtest(cs, {});
  assert.deepEqual(como1h.stats, solo.stats, 'en 1 h el modelo diario no participa');
  const como1d = Strategy.backtest(cs, {}, { scorer: Models.syncScorer(reg, { interval: '1d' }) });
  assert.notDeepEqual(como1d.stats, solo.stats, 'en 1 d sí participa');
});

test('normalizeIntervals: acepta solo temporalidades con forma válida', () => {
  assert.deepEqual(Models.normalizeIntervals(['1h', '1d', '1h', 'raro', '<x>']), ['1h', '1d']);
  assert.equal(Models.normalizeIntervals([]), undefined);
  assert.equal(Models.normalizeIntervals('1h'), undefined);
  assert.equal(Models.normalizeIntervals(undefined), undefined);
  assert.equal(Models.appliesTo({}, '1h'), true);
  assert.equal(Models.appliesTo({ intervals: ['1d'] }, '1h'), false);
  assert.equal(Models.appliesTo({ intervals: ['1d'] }, undefined), true, 'sin temporalidad conocida no se descarta');
});
