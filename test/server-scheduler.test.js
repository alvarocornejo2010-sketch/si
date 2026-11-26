const test = require('node:test');
const assert = require('node:assert/strict');
const { Scheduler, nextDue } = require('../server/scheduler.js');

const H = 3600 * 1000;
const t = (h, m = 0, s = 0) => Date.UTC(2026, 10, 26, h, m, s);

test('nextDue: el próximo cierre de vela más el retraso, siempre estrictamente en el futuro', () => {
  assert.equal(nextDue(t(12, 0, 2), ['1h'], 5), t(12, 0, 5), 'aún no se ha cumplido el retraso de esta hora');
  assert.equal(nextDue(t(12, 0, 5), ['1h'], 5), t(13, 0, 5), 'justo en el instante: pasa a la siguiente');
  assert.equal(nextDue(t(12, 30), ['1h'], 5), t(13, 0, 5));
  assert.equal(nextDue(t(23, 59, 59), ['1h'], 5), Date.UTC(2026, 10, 27, 0, 0, 5), 'cruza la medianoche');
});

test('nextDue: con varias temporalidades elige la más próxima; la diaria cierra a las 00:00 UTC', () => {
  assert.equal(nextDue(t(12, 30), ['1h', '1d'], 5), t(13, 0, 5));
  assert.equal(nextDue(t(23, 30), ['1h', '1d'], 5), t(24, 0, 5));
  assert.equal(nextDue(t(12, 10), ['15m', '1h'], 5), t(12, 15, 5));
  assert.equal(nextDue(t(12, 0, 6), ['4h'], 5), t(16, 0, 5), 'las de 4 h cierran a 00, 04, 08, 12, 16, 20');
});

function fakeClock(start) {
  let now = start;
  const queue = [];
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      const h = { fn, at: now + ms };
      queue.push(h);
      return h;
    },
    clearTimer: (h) => {
      const i = queue.indexOf(h);
      if (i >= 0) queue.splice(i, 1);
    },
    pending: () => queue.map((h) => h.at - now),
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        queue.sort((a, b) => a.at - b.at);
        const next = queue[0];
        if (!next || next.at > end) break;
        queue.shift();
        now = next.at;
        await next.fn();
        await new Promise((r) => setImmediate(r));
      }
      now = end;
    },
  };
}

function setup({ pendingFor = 0, startAt = t(12, 30), onError } = {}) {
  const clock = fakeClock(startAt);
  const runs = [];
  let pendingLeft = pendingFor;
  const sched = new Scheduler({
    intervals: ['1h'],
    delaySec: 5,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: () => {},
    runCycle: async (at) => {
      runs.push(at);
      if (onError && runs.length === 1) throw new Error('boom');
      const pending = pendingLeft-- > 0 ? [{ symbol: 'A', interval: '1h' }] : [];
      return { pending };
    },
  });
  return { clock, runs, sched };
}

test('arranca con un ciclo inmediato y luego uno por hora, 5 segundos después del cierre', async () => {
  const { clock, runs, sched } = setup();
  sched.start();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(runs, [t(12, 30)], 'ciclo de recuperación al arrancar');
  assert.deepEqual(clock.pending(), [30 * 60 * 1000 + 5000], 'el siguiente es a las 13:00:05');
  await clock.advance(30 * 60 * 1000 + 5000);
  await clock.advance(H);
  await clock.advance(H);
  assert.deepEqual(runs, [t(12, 30), t(13, 0, 5), t(14, 0, 5), t(15, 0, 5)]);
  sched.stop();
});

test('si el mercado aún no publicó la vela, reintenta a los 5, 10, 20, 40 y 60 s y luego espera al siguiente cierre', async () => {
  const { clock, runs, sched } = setup({ pendingFor: 99, startAt: t(12, 0, 5) });
  sched.start();
  await new Promise((r) => setImmediate(r));
  await clock.advance(5 * 60 * 1000); // los reintentos duran 135 s en total
  const offsets = runs.map((r) => (r - runs[0]) / 1000);
  assert.deepEqual(offsets, [0, 5, 15, 35, 75, 135], 'espera creciente');
  assert.equal(runs.length, 6, 'tras agotar los reintentos no sigue insistiendo');
  const lastRetry = runs.at(-1);
  await clock.advance(H);
  assert.equal(runs.filter((r) => r > lastRetry && r < t(13, 0, 5)).length, 0, 'entre medias no hace nada');
  assert.ok(runs.includes(t(13, 0, 5)), 'vuelve a intentarlo en el siguiente cierre');
  sched.stop();
});

test('los reintentos terminan en cuanto el ciclo deja de tener pendientes', async () => {
  const { clock, runs, sched } = setup({ pendingFor: 2, startAt: t(12, 0, 5) });
  sched.start();
  await new Promise((r) => setImmediate(r));
  await clock.advance(60 * 1000);
  assert.equal(runs.length, 3, 'dos reintentos y listo');
  assert.deepEqual(clock.pending(), [H - 60 * 1000], 'luego espera a las 13:00:05');
  sched.stop();
});

test('un ciclo que falla no detiene el planificador', async () => {
  const { clock, runs, sched } = setup({ onError: true });
  sched.start();
  await new Promise((r) => setImmediate(r));
  await clock.advance(H);
  assert.equal(runs.length, 2, 'sigue con el ciclo de las 13:00');
  sched.stop();
});

test('stop() cancela lo pendiente y start() dos veces no duplica ciclos', async () => {
  const { clock, runs, sched } = setup();
  sched.start();
  sched.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(runs.length, 1);
  sched.stop();
  assert.deepEqual(clock.pending(), []);
  await clock.advance(3 * H);
  assert.equal(runs.length, 1, 'parado: no hay más ciclos');
});
