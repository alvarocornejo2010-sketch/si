const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../server/store.js');

const analysis = (time, extra = {}) => ({ time, score: 60, signal: 'ENTRAR', price: 100, age: 1, models: [], ...extra });
const alertOf = (event = 'entry', extra = {}) => ({ event, signal: 'ENTRAR', title: 't', body: 'b', status: 'pending', ...extra });
const save = (s, symbol, time, opts = {}) =>
  s.saveCycle({
    symbol,
    interval: opts.interval || '1h',
    analysis: analysis(time, opts.analysis),
    state: opts.state || { inPos: true, signal: 'ENTRAR', time },
    alert: opts.alert === undefined ? null : opts.alert,
    now: opts.now || 1000,
  });

test('una vela ya procesada se ignora y no pisa el estado', () => {
  const s = Store.open(':memory:');
  assert.deepEqual(save(s, 'A', 100, { state: { inPos: true, signal: 'ENTRAR', time: 100 }, alert: alertOf() }).inserted, true);
  const dup = save(s, 'A', 100, { state: { inPos: false, signal: 'EVITAR', time: 100 }, alert: alertOf('exit') });
  assert.equal(dup.inserted, false);
  assert.deepEqual(s.getState('A', '1h'), { inPos: true, signal: 'ENTRAR', time: 100 });
  assert.equal(s.recentAlerts().length, 1, 'tampoco crea un segundo aviso');
  assert.equal(s.signals().length, 1);
});

test('es atómico: si falla el aviso, no queda ni la señal ni el estado', () => {
  const s = Store.open(':memory:');
  save(s, 'A', 100);
  assert.throws(() => save(s, 'A', 200, { state: { inPos: false, signal: 'ESPERAR', time: 200 }, alert: { event: 'exit', signal: 'ESPERAR', title: null, body: 'b', status: 'pending' } }));
  assert.equal(s.lastProcessed('A', '1h'), 100, 'la vela 200 no se guardó');
  assert.equal(s.getState('A', '1h').signal, 'ENTRAR', 'el estado no cambió');
  assert.equal(s.recentAlerts().length, 0);
  // y la base de datos sigue siendo utilizable
  assert.equal(save(s, 'A', 200).inserted, true);
});

test('un dato inválido en la señal también falla en voz alta, no se confunde con un duplicado', () => {
  const s = Store.open(':memory:');
  assert.throws(() => s.saveCycle({ symbol: 'A', interval: '1h', analysis: { time: 100, score: undefined, signal: 'ENTRAR', price: 1 }, state: { inPos: true, signal: 'ENTRAR', time: 100 }, alert: null, now: 1 }));
  assert.equal(s.lastProcessed('A', '1h'), null);
  assert.equal(s.getState('A', '1h'), null);
});

test('lastProcessed y getState distinguen pares y temporalidades', () => {
  const s = Store.open(':memory:');
  assert.equal(s.lastProcessed('A', '1h'), null);
  assert.equal(s.getState('A', '1h'), null);
  save(s, 'A', 100);
  save(s, 'A', 200);
  save(s, 'A', 50, { interval: '1d' });
  save(s, 'B', 300);
  assert.equal(s.lastProcessed('A', '1h'), 200);
  assert.equal(s.lastProcessed('A', '1d'), 50);
  assert.equal(s.lastProcessed('B', '1h'), 300);
  assert.equal(s.lastProcessed('B', '1d'), null);
});

test('latestSignals devuelve la última vela de cada par con el análisis completo', () => {
  const s = Store.open(':memory:');
  save(s, 'A', 100, { analysis: { score: 10 } });
  save(s, 'A', 200, { analysis: { score: 20, models: [{ id: 'rules' }] } });
  save(s, 'B', 150, { analysis: { score: 30 } });
  const latest = s.latestSignals().sort((x, y) => x.symbol.localeCompare(y.symbol));
  assert.deepEqual(latest.map((r) => [r.symbol, r.candleTime, r.analysis.score]), [['A', 200, 20], ['B', 150, 30]]);
  assert.deepEqual(latest[0].analysis.models, [{ id: 'rules' }]);
});

test('el diario se pagina, filtra y limita', () => {
  const s = Store.open(':memory:');
  for (let t = 1; t <= 10; t++) save(s, 'A', t * 100);
  save(s, 'B', 550);
  assert.equal(s.signals({ limit: 3 }).length, 3);
  assert.deepEqual(s.signals({ symbol: 'A', limit: 3 }).map((r) => r.candleTime), [1000, 900, 800], 'de la más reciente a la más antigua');
  assert.deepEqual(s.signals({ symbol: 'A', before: 500, limit: 10 }).map((r) => r.candleTime), [400, 300, 200, 100]);
  assert.equal(s.signals({ symbol: 'B' }).length, 1);
  assert.equal(s.signals({ limit: 99999 }).length, 11, 'el límite máximo no rompe la consulta');
  assert.equal(s.signals({ limit: -5 }).length, 1, 'un límite negativo se corrige a 1');
});

test('un aviso es único por par, vela y evento', () => {
  const s = Store.open(':memory:');
  const r1 = save(s, 'A', 100, { alert: alertOf('entry') });
  assert.ok(r1.alertId);
  // La misma vela no puede repetirse, y un evento distinto en otra vela sí se guarda.
  assert.equal(save(s, 'A', 100, { alert: alertOf('entry') }).inserted, false);
  assert.ok(save(s, 'A', 200, { alert: alertOf('entry') }).alertId);
  assert.equal(s.recentAlerts().length, 2);
});

test('estado de entrega de avisos: reintentos, límite de intentos y supresión', () => {
  const s = Store.open(':memory:');
  const { alertId } = save(s, 'A', 100, { alert: alertOf() });
  assert.equal(s.pendingAlerts().length, 1);
  s.markAlert(alertId, { status: 'failed', reason: 'sin red' });
  assert.deepEqual(s.pendingAlerts().map((a) => [a.status, a.attempts, a.reason]), [['failed', 1, 'sin red']]);
  s.markAlert(alertId, { status: 'failed', reason: 'sin red' });
  s.markAlert(alertId, { status: 'failed', reason: 'sin red' });
  assert.equal(s.pendingAlerts(3).length, 0, 'tras 3 intentos deja de reintentarse');
  assert.equal(s.recentAlerts()[0].status, 'failed');

  const b = save(s, 'A', 200, { alert: alertOf() }).alertId;
  s.markAlert(b, { status: 'sent', sentAt: 5000 });
  const sent = s.recentAlerts().find((a) => a.id === b);
  assert.deepEqual([sent.status, sent.sentAt, sent.attempts], ['sent', 5000, 1]);
  assert.equal(s.pendingAlerts().length, 0);

  const c = save(s, 'A', 300, { alert: alertOf() }).alertId;
  s.markAlert(c, { status: 'suppressed', reason: 'caducado', attempted: false });
  assert.equal(s.recentAlerts().find((a) => a.id === c).attempts, 0, 'suprimir no cuenta como intento');
});

test('recentAlerts: de más nuevo a más antiguo, con "after" para pedir solo los nuevos', () => {
  const s = Store.open(':memory:');
  const ids = [100, 200, 300].map((t) => save(s, 'A', t, { alert: alertOf() }).alertId);
  assert.deepEqual(s.recentAlerts(10).map((a) => a.id), ids.slice().reverse());
  assert.deepEqual(s.recentAlerts(10, ids[0]).map((a) => a.id), [ids[2], ids[1]]);
  assert.equal(s.recentAlerts(1).length, 1);
});

test('los datos persisten en disco entre aperturas y la base se crea sola', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-'));
  const file = path.join(dir, 'sub', 'radar.sqlite'); // la carpeta no existe todavía
  try {
    const a = Store.open(file);
    save(a, 'A', 100, { alert: alertOf() });
    a.setMeta('clave', 'valor');
    a.close();
    const b = Store.open(file);
    assert.equal(b.lastProcessed('A', '1h'), 100);
    assert.equal(b.getState('A', '1h').inPos, true);
    assert.equal(b.recentAlerts().length, 1);
    assert.equal(b.getMeta('clave'), 'valor');
    assert.equal(b.getMeta('no-existe'), null);
    b.setMeta('clave', 'otro');
    assert.equal(b.getMeta('clave'), 'otro');
    b.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('una base de datos de una versión más nueva se rechaza en lugar de corromperse', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-'));
  const file = path.join(dir, 'radar.sqlite');
  try {
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    assert.throws(() => Store.open(file), /versión más nueva/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
