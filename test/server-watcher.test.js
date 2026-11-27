const test = require('node:test');
const assert = require('node:assert/strict');
const Models = require('../js/models.js');
const { Watcher } = require('../server/watcher.js');
const { regimeSeries, nowAt, makeWatcher, oracle, testConfig } = require('./server-helpers.js');

const END = Date.UTC(2026, 10, 26, 12) / 1000;
const N = 1300;
const K0 = N - 170; // primera vela que procesa el vigilante en las pruebas largas
const K1 = N - 2; // la última vela del registro hace de vela en curso
const CFG = { enterScore: 45, atrStop: 1.5, atrTarget: 3 };
const series = regimeSeries(N, END, { seed: 13 }); // con entradas, salidas y avisos de "evitar"

const rowsOf = (store) => store.signals({ symbol: 'AAAUSDT', interval: '1h', limit: 500 });
const alertsOf = (store) => store.recentAlerts(200).reverse();

async function run(w, from, to) {
  for (let k = from; k <= to; k++) await w.watcher.runCycle(nowAt(series, k));
}

test('el primer ciclo guarda solo la última vela cerrada y no avisa (fija la referencia)', async () => {
  const w = makeWatcher({ series: { AAAUSDT: series } });
  const r = await w.watcher.runCycle(nowAt(series, K0));
  assert.equal(r.processed, 1);
  assert.deepEqual(r.pending, []);
  const rows = rowsOf(w.store);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].candleTime, series[K0].time, 'la vela analizada es la que acaba de cerrar, no la que está abierta');
  assert.equal(alertsOf(w.store).length, 0);
  assert.ok(w.store.getState('AAAUSDT', '1h'));
});

test('hora a hora, el diario y los avisos coinciden con un recorrido independiente de las mismas velas', async () => {
  const w = makeWatcher({ series: { AAAUSDT: series } });
  await run(w, K0, K1);
  const rows = rowsOf(w.store);
  assert.equal(rows.length, K1 - K0 + 1, 'una fila por hora');
  assert.deepEqual(rows.map((r) => r.candleTime).reverse(), series.slice(K0, K1 + 1).map((c) => c.time), 'sin huecos ni duplicados');

  const expected = await oracle(series, w.registry, CFG, K0, K1);
  assert.ok(expected.length >= 4, `la serie debería producir varios eventos (hay ${expected.length})`);
  const got = alertsOf(w.store)
    .filter((a) => a.event !== 'avoid') // el aviso de "evitar" está desactivado por defecto
    .map((a) => ({ time: a.candleTime, event: a.event }));
  assert.deepEqual(got, expected.filter((e) => e.event !== 'avoid').map((e) => ({ time: e.time, event: e.event })));
  assert.ok(alertsOf(w.store).every((a) => a.status === 'local'), 'sin canal externo los avisos quedan solo para la web');
});

test('ejecutar el mismo ciclo otra vez no duplica nada ni vuelve a descargar datos', async () => {
  const w = makeWatcher({ series: { AAAUSDT: series } });
  await run(w, K0, K0 + 5);
  const before = { rows: rowsOf(w.store).length, alerts: alertsOf(w.store).length, calls: w.source.calls.length };
  const again = await w.watcher.runCycle(nowAt(series, K0 + 5)); // misma hora
  const later = await w.watcher.runCycle(nowAt(series, K0 + 5) + 30 * 60 * 1000); // media hora después, misma vela
  assert.equal(again.upToDate, 1);
  assert.equal(later.upToDate, 1);
  assert.equal(again.processed + later.processed, 0);
  assert.deepEqual({ rows: rowsOf(w.store).length, alerts: alertsOf(w.store).length, calls: w.source.calls.length }, before, 'ni filas, ni avisos, ni peticiones nuevas');
});

test('tras un reinicio continúa donde lo dejó, con el mismo resultado que sin reiniciar', async () => {
  const continuo = makeWatcher({ series: { AAAUSDT: series } });
  await run(continuo, K0, K0 + 60);

  const a = makeWatcher({ series: { AAAUSDT: series } });
  await run(a, K0, K0 + 30);
  // "Reinicio": un vigilante nuevo sobre la misma base de datos, sin memoria de lo anterior.
  const b = new Watcher({ config: a.config, store: a.store, source: a.source, registry: a.registry, notifier: null });
  await run({ watcher: b }, K0 + 31, K0 + 60);

  assert.deepEqual(rowsOf(a.store).map((r) => [r.candleTime, r.score, r.signal]), rowsOf(continuo.store).map((r) => [r.candleTime, r.score, r.signal]));
  assert.deepEqual(alertsOf(a.store).map((x) => [x.candleTime, x.event]), alertsOf(continuo.store).map((x) => [x.candleTime, x.event]));
});

test('tras horas parado recupera las velas perdidas pero solo avisa de las recientes', async () => {
  const base = K0 + 50; // se parte de una vela más avanzada para que el parón quepa en el límite de recuperación
  const registry = makeWatcher({ series: { AAAUSDT: series } }).registry;
  const events = await oracle(series, registry, CFG, base, K1);
  const e = (events.find((x) => x.event !== 'avoid' && x.index - base >= 6 && x.index - base <= 30) || {}).index;
  assert.ok(e !== undefined, 'la serie debería tener un evento a entre 6 y 30 velas del inicio');

  const w = makeWatcher({ series: { AAAUSDT: series } });
  await run(w, base, base + 2);
  // El servicio está parado desde base+3 hasta e+2: al volver, hay que procesar de golpe esas velas.
  const resume = await w.watcher.runCycle(nowAt(series, e + 2));
  assert.equal(resume.processed, e + 2 - (base + 2), 'procesa todas las velas perdidas');
  assert.equal(rowsOf(w.store).length, e + 2 - base + 1, 'el diario no tiene huecos');

  const expected = await oracle(series, w.registry, CFG, base, e + 2);
  const stored = alertsOf(w.store).filter((a) => a.event !== 'avoid');
  assert.deepEqual(stored.map((a) => [a.candleTime, a.event]), expected.filter((x) => x.event !== 'avoid').map((x) => [x.time, x.event]), 'el estado se reconstruye igual que si hubiera estado en marcha');
  for (const a of stored) {
    const idx = series.findIndex((c) => c.time === a.candleTime);
    if (idx <= e) assert.deepEqual([a.status, a.reason], ['suppressed', 'antiguo'], `el aviso de la vela ${idx - base} es antiguo`);
    else assert.equal(a.status, 'local', 'los avisos de las últimas velas siguen siendo útiles');
  }
  assert.ok(stored.some((a) => a.status === 'suppressed'), 'hay al menos un aviso antiguo suprimido');
});

test('si el parón es muy largo, recupera como mucho las últimas 48 velas', async () => {
  const w = makeWatcher({ series: { AAAUSDT: series } });
  await run(w, K0, K0 + 1);
  const r = await w.watcher.runCycle(nowAt(series, K0 + 100));
  assert.equal(r.processed, 48);
  assert.equal(rowsOf(w.store)[0].candleTime, series[K0 + 100].time, 'termina en la última vela cerrada');
});

test('un par que falla no impide procesar los demás, y se recupera cuando vuelve', async () => {
  const w = makeWatcher({ series: { AAAUSDT: series, BBBUSDT: regimeSeries(N, END, { seed: 7 }) } });
  w.source.failing.add('BBBUSDT');
  const r1 = await w.watcher.runCycle(nowAt(series, K0));
  assert.equal(r1.processed, 1);
  assert.equal(r1.failed, 1);
  assert.match(r1.errors[0], /BBBUSDT 1h: fallo simulado/);
  assert.deepEqual(r1.pending, [{ symbol: 'BBBUSDT', interval: '1h', reason: 'error' }], 'un fallo de red se reintenta pronto, igual que una vela sin publicar');
  assert.equal(w.store.lastProcessed('AAAUSDT', '1h'), series[K0].time);
  assert.equal(w.store.lastProcessed('BBBUSDT', '1h'), null);

  w.source.failing.delete('BBBUSDT');
  const r2 = await w.watcher.runCycle(nowAt(series, K0 + 1));
  assert.equal(r2.failed, 0);
  assert.equal(r2.processed, 2);
  assert.equal(w.store.lastProcessed('BBBUSDT', '1h'), series[K0 + 1].time);
});

test('si el mercado aún no ha publicado la vela, queda pendiente y se procesa al reintentar', async () => {
  const w = makeWatcher({ series: { AAAUSDT: series } });
  await run(w, K0, K0);
  w.source.stale.AAAUSDT = 1;
  const r1 = await w.watcher.runCycle(nowAt(series, K0 + 1));
  assert.deepEqual(r1.pending, [{ symbol: 'AAAUSDT', interval: '1h', reason: 'sin-publicar' }]);
  assert.equal(r1.processed, 0);
  assert.equal(rowsOf(w.store).length, 1, 'no guarda nada con datos atrasados');
  const r2 = await w.watcher.runCycle(nowAt(series, K0 + 1) + 10000);
  assert.deepEqual(r2.pending, []);
  assert.equal(r2.processed, 1);
});

test('con muy pocas velas no inventa señales', async () => {
  const short = regimeSeries(120, END, { seed: 3 });
  const w = makeWatcher({ series: { AAAUSDT: short } });
  const r = await w.watcher.runCycle(nowAt(short, 110));
  assert.equal(r.skipped, 1);
  assert.equal(r.failed, 0);
  assert.equal(rowsOf(w.store).length, 0);
});

test('los avisos de "evitar" solo se generan si se activan', async () => {
  const off = makeWatcher({ series: { AAAUSDT: series }, env: { ALERT_AVOID: 'false' } });
  const on = makeWatcher({ series: { AAAUSDT: series }, env: { ALERT_AVOID: 'true' } });
  await run(off, K0, K1);
  await run(on, K0, K1);
  assert.equal(alertsOf(off.store).filter((a) => a.event === 'avoid').length, 0);
  assert.ok(alertsOf(on.store).filter((a) => a.event === 'avoid').length >= 3);
  assert.equal(alertsOf(on.store).filter((a) => a.event !== 'avoid').length, alertsOf(off.store).length, 'el resto de avisos no cambia');
});

test('la vela en curso se actualiza para mostrar el precio, sin crear señales', async () => {
  const mine = regimeSeries(N, END, { seed: 13 });
  const w = makeWatcher({ series: { AAAUSDT: mine } });
  await run(w, K0, K0 + 3);
  const forming = mine[K0 + 4];
  const before = w.watcher.getCandles('AAAUSDT', '1h').at(-1);
  assert.equal(before.time, forming.time);
  forming.close = forming.close * 1.01; // el precio se mueve dentro de la vela
  await w.watcher.refreshLive(nowAt(mine, K0 + 3) + 20 * 60 * 1000);
  const after = w.watcher.getCandles('AAAUSDT', '1h').at(-1);
  assert.equal(after.close, forming.close);
  assert.equal(after.closed, false);
  assert.equal(rowsOf(w.store).length, 4, 'no se añade ninguna señal');
});

test('con datos simulados los avisos llevan el prefijo [Demo]', async () => {
  const w = makeWatcher({ series: { AAAUSDT: series }, env: { DATA_SOURCE: 'demo', ALERT_AVOID: 'true' } });
  await run(w, K0, K1);
  const alerts = alertsOf(w.store);
  assert.ok(alerts.length > 0);
  assert.ok(alerts.every((a) => a.title.startsWith('[Demo] ')));
});

// ─────────────────────────── envío por Telegram ───────────────────────────

function recorder({ failTimes = 0, failWith = 'sin red' } = {}) {
  const sent = [];
  let fails = failTimes;
  return {
    sent,
    notifier: {
      name: 'prueba',
      async send(text) {
        if (fails > 0) {
          fails--;
          throw new Error(failWith);
        }
        sent.push(text);
      },
    },
  };
}

async function firstEvent() {
  const reg = Models.createRegistry();
  reg.register(Models.rulesModel);
  return (await oracle(series, reg, CFG, K0, K1)).filter((e) => e.event !== 'avoid')[0];
}

test('los avisos recientes se envían una vez, con título, detalle y enlace', async () => {
  const ev = await firstEvent();
  const rec = recorder();
  const w = makeWatcher({ series: { AAAUSDT: series }, notifier: rec.notifier, env: { PUBLIC_URL: 'https://radar.example.com/' } });
  await run(w, K0, ev.index + 3);
  const alerts = alertsOf(w.store).filter((a) => a.event !== 'avoid');
  assert.ok(alerts.length >= 1);
  assert.equal(rec.sent.length, alerts.length, 'se envía una sola vez cada aviso');
  assert.ok(alerts.every((a) => a.status === 'sent' && a.sentAt));
  assert.match(rec.sent[0], /AAA\/USDT/);
  assert.match(rec.sent[0], /https:\/\/radar\.example\.com$/m, 'enlace al panel sin barra final');
  assert.match(rec.sent[0], /^(🟢|🟡|🔴)/);
});

test('si el envío falla se reintenta en el siguiente ciclo y no se envía dos veces', async () => {
  const ev = await firstEvent();
  const rec = recorder({ failTimes: 1 });
  const w = makeWatcher({ series: { AAAUSDT: series }, notifier: rec.notifier });
  await run(w, K0, ev.index);
  const a1 = alertsOf(w.store).find((a) => a.candleTime === series[ev.index].time);
  assert.deepEqual([a1.status, a1.attempts, a1.reason], ['failed', 1, 'sin red']);
  assert.equal(rec.sent.length, 0);

  await w.watcher.runCycle(nowAt(series, ev.index + 1)); // una hora después: sigue siendo reciente
  const a2 = alertsOf(w.store).find((a) => a.candleTime === series[ev.index].time);
  assert.equal(a2.status, 'sent');
  assert.equal(rec.sent.length, 1);

  await w.watcher.runCycle(nowAt(series, ev.index + 2));
  assert.equal(rec.sent.filter((t) => t.includes('AAA/USDT')).length, rec.sent.length, 'no se reenvía lo ya enviado');
  assert.equal(alertsOf(w.store).find((a) => a.candleTime === series[ev.index].time).attempts, 2);
});

test('un aviso que no se pudo enviar en hora y media se descarta por caducado', async () => {
  const ev = await firstEvent();
  const rec = recorder({ failTimes: 99 });
  const w = makeWatcher({ series: { AAAUSDT: series }, notifier: rec.notifier });
  await run(w, K0, ev.index + 2);
  const a = alertsOf(w.store).find((x) => x.candleTime === series[ev.index].time);
  assert.deepEqual([a.status, a.reason], ['suppressed', 'caducado']);
  assert.equal(rec.sent.length, 0);
});

test('el servidor sigue funcionando aunque el canal de avisos esté caído', async () => {
  const ev = await firstEvent();
  const rec = recorder({ failTimes: 99 });
  const w = makeWatcher({ series: { AAAUSDT: series }, notifier: rec.notifier });
  await assert.doesNotReject(run(w, K0, ev.index + 3));
  assert.equal(rowsOf(w.store).length, ev.index + 3 - K0 + 1, 'el diario sigue completo');
});

test('los ciclos nunca se solapan, aunque se lancen a la vez', async () => {
  const w = makeWatcher({ series: { AAAUSDT: series } });
  let active = 0;
  let maxActive = 0;
  const original = w.source.klines.bind(w.source);
  w.source.klines = async (...args) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 15));
    try {
      return await original(...args);
    } finally {
      active--;
    }
  };
  await Promise.all([w.watcher.runCycle(nowAt(series, K0)), w.watcher.runCycle(nowAt(series, K0 + 1)), w.watcher.runCycle(nowAt(series, K0 + 2))]);
  assert.equal(maxActive, 1);
  assert.equal(rowsOf(w.store).length, 3);
});

test('guarda un resumen del último ciclo', async () => {
  const w = makeWatcher({ series: { AAAUSDT: series } });
  await run(w, K0, K0 + 1);
  assert.equal(w.watcher.lastCycle.processed, 1);
  const saved = JSON.parse(w.store.getMeta('lastCycle'));
  assert.equal(saved.at, nowAt(series, K0 + 1));
  assert.equal(typeof testConfig().strategy.enterScore, 'number');
});

// ─────────────────────────── reconstrucción con la base vacía ───────────────────────────

test('con la base vacía reconstruye las últimas 120 velas y el estado queda igual que si hubiera estado siempre en marcha', async () => {
  const K = K0 + 100;
  // Referencia: un vigilante que empezó 119 velas antes y ha ido hora a hora.
  const continuo = makeWatcher({ series: { AAAUSDT: series }, env: { REBUILD_CANDLES: '1' } });
  await run(continuo, K - 119, K);

  // El servicio gratuito se duerme y se borra la base: un solo ciclo con la base vacía.
  const nuevo = makeWatcher({ series: { AAAUSDT: series }, env: { REBUILD_CANDLES: '120' } });
  const r = await nuevo.watcher.runCycle(nowAt(series, K));
  assert.equal(r.processed, 120);

  const sig = (w) => rowsOf(w.store).map((x) => [x.candleTime, x.score, x.signal]);
  assert.deepEqual(sig(nuevo), sig(continuo), 'mismo diario');
  assert.deepEqual(nuevo.store.getState('AAAUSDT', '1h'), continuo.store.getState('AAAUSDT', '1h'), 'mismo estado de los avisos');
  assert.deepEqual(alertsOf(nuevo.store).map((a) => [a.candleTime, a.event]), alertsOf(continuo.store).map((a) => [a.candleTime, a.event]), 'mismos eventos');
});

test('al reconstruir no se avisa de lo antiguo: solo lo reciente puede avisar', async () => {
  const w = makeWatcher({ series: { AAAUSDT: series }, env: { REBUILD_CANDLES: '120' }, notifier: recorder().notifier });
  // El último ciclo se hace justo tras el cierre de una vela con evento, para tener uno reciente.
  const ev = (await oracle(series, w.registry, CFG, K0 + 50, K1)).filter((e) => e.event !== 'avoid').find((e) => e.index - K0 >= 130);
  const rec = recorder();
  const w2 = makeWatcher({ series: { AAAUSDT: series }, env: { REBUILD_CANDLES: '120' }, notifier: rec.notifier });
  await w2.watcher.runCycle(nowAt(series, ev ? ev.index : K0 + 140));
  const alerts = alertsOf(w2.store);
  assert.ok(alerts.length >= 1, 'la reconstrucción debería tener eventos');
  const latestTime = series[ev ? ev.index : K0 + 140].time;
  for (const a of alerts) {
    if (a.candleTime < latestTime - 3600) assert.deepEqual([a.status, a.reason], ['suppressed', 'antiguo'], 'lo antiguo no se envía');
  }
  assert.equal(rec.sent.length, alerts.filter((a) => a.status === 'sent').length);
  assert.ok(rec.sent.length <= 2, 'como mucho avisos de las últimas velas');
});

test('con pocas velas la reconstrucción salta las que no tienen datos suficientes, sin fallar', async () => {
  const short = regimeSeries(260, END, { seed: 3 });
  const w = makeWatcher({ series: { AAAUSDT: short }, env: { REBUILD_CANDLES: '120' } });
  const r = await w.watcher.runCycle(nowAt(short, 258));
  assert.equal(r.failed, 0);
  assert.equal(r.skipped, 0);
  assert.ok(r.processed > 50 && r.processed < 120, `procesó ${r.processed}`);
  assert.equal(w.store.lastProcessed('AAAUSDT', '1h'), short[258].time);
});

test('la reconstrucción no bloquea el servidor: cede el turno entre velas', async () => {
  const w = makeWatcher({ series: { AAAUSDT: series }, env: { REBUILD_CANDLES: '120' } });
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  await w.watcher.runCycle(nowAt(series, K0 + 100));
  clearInterval(timer);
  assert.ok(ticks >= 5, `otras tareas pudieron ejecutarse durante la reconstrucción (${ticks})`);
});
