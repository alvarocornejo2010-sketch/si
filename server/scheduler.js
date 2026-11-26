// Planificador: lanza un ciclo al cierre de cada vela y reintenta si el mercado aún no la ha publicado.
const MarketData = require('../js/data.js');

/** Próximo instante (ms) en que se cierra alguna vela, más el retraso de cortesía, estrictamente posterior a `nowMs`. */
function nextDue(nowMs, intervals, delaySec) {
  const delay = delaySec * 1000;
  let best = Infinity;
  for (const iv of intervals) {
    const ms = MarketData.INTERVAL_SEC[iv] * 1000;
    const k = Math.floor((nowMs - delay) / ms) + 1;
    best = Math.min(best, k * ms + delay);
  }
  return best;
}

class Scheduler {
  /**
   * @param runCycle async (nowMs) => { pending: [...] }  ciclo del vigilante
   * `now`, `setTimer` y `clearTimer` se pueden sustituir en las pruebas.
   */
  constructor({ intervals, delaySec, runCycle, onTick, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, retryDelaysSec = [5, 10, 20, 40, 60], log = () => {} }) {
    Object.assign(this, { intervals, delaySec, runCycle, onTick, now, setTimer, clearTimer, retryDelaysSec, log });
    this.timer = null;
    this.running = false;
    this.retry = 0;
  }

  /** Arranca con un ciclo inmediato (recupera lo que se perdió mientras estuvo parado). */
  start() {
    if (this.running) return;
    this.running = true;
    this.fire();
  }

  stop() {
    this.running = false;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
  }

  async fire() {
    this.timer = null;
    if (!this.running) return;
    let result = null;
    try {
      result = await this.runCycle(this.now());
    } catch (e) {
      this.log('error', `El ciclo falló: ${(e && e.message) || e}`);
    }
    if (!this.running) return;

    const toNext = nextDue(this.now(), this.intervals, this.delaySec) - this.now();
    let wait = toNext;
    if (result && result.pending && result.pending.length) {
      if (this.retry < this.retryDelaysSec.length) wait = Math.min(toNext, this.retryDelaysSec[this.retry++] * 1000);
      else this.retry = 0; // se agotaron los reintentos: se espera al siguiente cierre
    } else {
      this.retry = 0;
    }
    if (this.onTick) this.onTick({ nextInMs: wait });
    this.timer = this.setTimer(() => this.fire(), Math.max(1000, wait));
  }
}

module.exports = { Scheduler, nextDue };
