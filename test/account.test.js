const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../js/account.js');
const Strategy = require('../js/strategy.js');

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const btc = { id: 'abc123', symbol: 'BTCUSDT', qty: 0.01, entry: 100000, stop: 98000, target: 106000 };

test('parsePosition: acepta datos válidos (también con coma decimal) y normaliza el par', () => {
  const r = A.parsePosition({ symbol: 'btcusdt', qty: '0,01', entry: '100000', stop: 98000, target: '', note: 'x'.repeat(200) }, { id: 'id01' });
  assert.equal(r.ok, true);
  assert.equal(r.position.symbol, 'BTCUSDT');
  assert.equal(r.position.qty, 0.01);
  assert.equal(r.position.target, null);
  assert.equal(r.position.note.length, 80);
  assert.equal(r.position.id, 'id01');
});

test('parsePosition: rechaza lo que impediría medir el riesgo', () => {
  const ok = { symbol: 'BTCUSDT', qty: 1, entry: 100, stop: 90 };
  assert.match(A.parsePosition({ ...ok, symbol: '' }).error, /par/);
  assert.match(A.parsePosition({ ...ok, symbol: 'a b' }).error, /par/);
  for (const bad of [0, -1, 'abc', NaN, Infinity, null, undefined]) {
    assert.equal(A.parsePosition({ ...ok, qty: bad }).ok, false, `qty ${bad}`);
    assert.equal(A.parsePosition({ ...ok, entry: bad }).ok, false, `entry ${bad}`);
    assert.match(A.parsePosition({ ...ok, stop: bad }).error || '', /stop/i, `stop ${bad}`);
  }
  assert.match(A.parsePosition({ ...ok, stop: 100 }).error, /por debajo/);
  assert.match(A.parsePosition({ ...ok, stop: 120 }).error, /por debajo/);
  assert.match(A.parsePosition({ ...ok, target: 100 }).error, /objetivo/);
  assert.match(A.parsePosition({ ...ok, target: 'x' }).error, /objetivo/);
  assert.equal(A.parsePosition({ ...ok, target: 150 }).ok, true);
});

test('sanitize: descarta lo inválido y repetido, limita el número y repone valores por defecto', () => {
  const good = (i) => ({ id: `pos${String(i).padStart(3, '0')}`, symbol: 'ETHUSDT', qty: 1, entry: 100, stop: 90 });
  const raw = { positions: [good(1), good(1), { ...good(2), stop: 200 }, { ...good(3), id: 'MAL ID' }, null, 5, good(4)], maxOpenRiskPct: 'x', feePct: -1 };
  const s = A.sanitize(raw);
  assert.deepEqual(s.positions.map((p) => p.id), ['pos001', 'pos004']);
  assert.equal(s.maxOpenRiskPct, 5);
  assert.equal(s.feePct, 0.1);
  const many = A.sanitize({ positions: Array.from({ length: 80 }, (_, i) => good(i)) });
  assert.equal(many.positions.length, A.MAX_POSITIONS);
  assert.deepEqual(A.sanitize(null), { positions: [], maxOpenRiskPct: 5, feePct: 0.1 });
  assert.deepEqual(A.sanitize('basura').positions, []);
});

test('evaluate: ganancia, riesgos y distancias con números comprobados a mano', () => {
  const e = A.evaluate(btc, 99000);
  assert.equal(e.cost, 1000);
  assert.equal(e.riskAtEntry, 20);
  close(e.value, 990);
  close(e.pnl, -10);
  close(e.pnlPct, -1);
  close(e.rNow, -0.5);
  close(e.toStopPct, (99000 / 98000 - 1) * 100);
  close(e.toTargetPct, (106000 / 99000 - 1) * 100);
  close(e.riskToStop, 10);
  assert.equal(e.status, 'ok');
});

test('evaluate: estados en los límites exactos', () => {
  const st = (p) => A.evaluate(btc, p).status;
  assert.equal(st(100000), 'ok');
  assert.equal(st(98500.01), 'ok'); // queda más del 25 % del recorrido
  assert.equal(st(98500), 'near-stop'); // exactamente el 25 %
  assert.equal(st(98000.01), 'near-stop');
  assert.equal(st(98000), 'stop');
  assert.equal(st(90000), 'stop');
  assert.equal(st(104799.99), 'ok');
  assert.equal(st(104800), 'near-target'); // 80 % del camino
  assert.equal(st(105999), 'near-target');
  assert.equal(st(106000), 'target');
  assert.equal(st(120000), 'target');
  assert.equal(A.evaluate({ ...btc, target: null }, 120000).status, 'ok'); // sin objetivo no hay "cerca del objetivo"
  assert.equal(A.evaluate({ ...btc, target: null }, 120000).toTargetPct, null);
});

test('evaluate: sin precio no se inventa nada', () => {
  for (const price of [null, undefined, NaN]) {
    const e = A.evaluate(btc, price);
    assert.equal(e.status, 'unknown');
    assert.equal(e.pnl, null);
    assert.equal(e.riskToStop, null);
    assert.equal(e.cost, 1000);
  }
});

test('summarize: totales, exposición por par y avisos', () => {
  const eth = { id: 'def456', symbol: 'ETHUSDT', qty: 0.2, entry: 2500, stop: 2400, target: 2800 };
  const account = { positions: [{ ...btc, qty: 0.005 }, eth], maxOpenRiskPct: 5 };
  const s = A.summarize(account, 1000, { BTCUSDT: 99000, ETHUSDT: 2600 });
  close(s.invested, 1000);
  close(s.free, 0);
  close(s.pnl, -5 + 20);
  close(s.equity, 1015);
  close(s.openRisk, 5 + 40);
  close(s.openRiskPct, 4.5);
  assert.deepEqual(s.pairs.map((p) => p.symbol).sort(), ['BTCUSDT', 'ETHUSDT']);
  close(s.pairs[0].pctOfCapital, 50);
  const codes = s.warnings.map((w) => w.code).sort();
  assert.deepEqual(codes, ['concentration', 'correlation']); // 4,5 % de riesgo no pasa el límite del 5 %

  const strict = A.summarize({ ...account, maxOpenRiskPct: 4 }, 1000, { BTCUSDT: 99000, ETHUSDT: 2600 });
  assert.ok(strict.warnings.some((w) => w.code === 'risk-limit' && /4,5 %/.test(w.text)));
});

test('summarize: capital menor que lo invertido, y posiciones sin precio', () => {
  const s = A.summarize({ positions: [btc] }, 500, { BTCUSDT: null });
  assert.ok(s.warnings.some((w) => w.code === 'over-capital'));
  assert.ok(s.warnings.some((w) => w.code === 'no-price'));
  assert.equal(s.pnl, 0);
  assert.equal(s.openRisk, 20); // sin precio se toma el riesgo desde la entrada
  const empty = A.summarize(null, 1000, {});
  assert.equal(empty.positions.length, 0);
  assert.equal(empty.free, 1000);
  assert.deepEqual(empty.warnings, []);
});

test('sizeNew: riesgo fijo, comisiones en R y coherencia con Strategy.positionSize cuando no hay límites', () => {
  const s = A.sizeNew({ capital: 1000, riskPct: 1, entry: 100, stop: 98, free: 1000, openRisk: 0 });
  close(s.qty, 5);
  close(s.notional, 500);
  close(s.actualRisk, 10);
  close(s.feeCost, 1); // 0,1 % de 500 dos veces
  close(s.feeInR, 0.1);
  assert.equal(s.limitedBy, null);
  const ref = Strategy.positionSize({ capital: 1000, riskPct: 1, entry: 100, stop: 98 });
  close(ref.qty, s.qty);
  close(ref.actualRisk, s.actualRisk);
});

test('sizeNew: se limita por el dinero libre, por el riesgo total y se bloquea si no queda margen', () => {
  const base = { capital: 1000, riskPct: 1, entry: 100, stop: 98, free: 1000, openRisk: 0 };
  const cash = A.sizeNew({ ...base, free: 300 });
  assert.equal(cash.limitedBy, 'cash');
  close(cash.qty, 300 / 100.1);
  assert.ok(cash.notional * 1.001 <= 300 + 1e-9); // con comisión de compra incluida, nunca se pasa del dinero libre
  const room = A.sizeNew({ ...base, openRisk: 48 }); // límite 5 % = 50; quedan 2 de riesgo
  assert.equal(room.limitedBy, 'risk-limit');
  close(room.qty, 1);
  close(room.actualRisk, 2);
  const none = A.sizeNew({ ...base, openRisk: 50 });
  assert.equal(none.limitedBy, 'no-room');
  assert.equal(none.qty, 0);
  assert.equal(none.feeInR, null);
  const noCash = A.sizeNew({ ...base, free: 0 });
  assert.equal(noCash.qty, 0);
  assert.equal(noCash.limitedBy, 'cash');
  const negFree = A.sizeNew({ ...base, free: -50 });
  assert.equal(negFree.qty, 0);
});

test('sizeNew: entradas inválidas devuelven null', () => {
  const ok = { capital: 1000, riskPct: 1, entry: 100, stop: 98 };
  assert.equal(A.sizeNew({ ...ok, stop: 100 }), null);
  assert.equal(A.sizeNew({ ...ok, capital: 0 }), null);
  assert.equal(A.sizeNew({ ...ok, riskPct: 0 }), null);
  assert.equal(A.sizeNew({ ...ok, entry: 0 }), null);
});

test('statusChanges: solo avisa de empeoramientos o cercanías nuevas, no de la primera lectura ni de repeticiones', () => {
  const ev = (status) => [{ id: 'a1', symbol: 'BTCUSDT', status }];
  assert.deepEqual(A.statusChanges(null, ev('stop')), []); // primera lectura
  assert.deepEqual(A.statusChanges({}, ev('stop')), []);
  assert.deepEqual(A.statusChanges({ a1: 'ok' }, ev('ok')), []);
  assert.deepEqual(A.statusChanges({ a1: 'near-stop' }, ev('near-stop')), []);
  assert.equal(A.statusChanges({ a1: 'ok' }, ev('near-stop'))[0].status, 'near-stop');
  assert.equal(A.statusChanges({ a1: 'near-stop' }, ev('stop'))[0].status, 'stop');
  assert.equal(A.statusChanges({ a1: 'ok' }, ev('target'))[0].status, 'target');
  assert.deepEqual(A.statusChanges({ a1: 'stop' }, ev('near-stop')), []); // recuperación: sin aviso
  assert.deepEqual(A.statusChanges({ a1: 'near-stop' }, ev('ok')), []);
  assert.deepEqual(A.statusChanges({ a1: 'near-stop' }, ev('unknown')), []);
  assert.deepEqual(A.statusChanges({ a1: 'unknown' }, ev('ok')), []);
});

test('signalChanges: avisa solo si un par con posición abierta pierde la señal de entrada', () => {
  const held = ['BTCUSDT', 'ETHUSDT', 'BTCUSDT'];
  assert.deepEqual(A.signalChanges({ BTCUSDT: 'A_FAVOR' }, { BTCUSDT: 'ESPERAR' }, held), [{ symbol: 'BTCUSDT', from: 'A_FAVOR', to: 'ESPERAR' }]);
  assert.deepEqual(A.signalChanges({ BTCUSDT: 'ESPERAR' }, { BTCUSDT: 'EVITAR' }, held), [{ symbol: 'BTCUSDT', from: 'ESPERAR', to: 'EVITAR' }]);
  assert.deepEqual(A.signalChanges({ BTCUSDT: 'ESPERAR' }, { BTCUSDT: 'A_FAVOR' }, held), []); // mejora: sin aviso
  assert.deepEqual(A.signalChanges({ BTCUSDT: 'A_FAVOR' }, { BTCUSDT: 'A_FAVOR' }, held), []);
  assert.deepEqual(A.signalChanges({}, { BTCUSDT: 'EVITAR' }, held), []); // primera lectura
  assert.deepEqual(A.signalChanges({ SOLUSDT: 'A_FAVOR' }, { SOLUSDT: 'ESPERAR' }, held), []); // sin posición en ese par
  assert.deepEqual(A.signalChanges(null, null, held), []);
});
