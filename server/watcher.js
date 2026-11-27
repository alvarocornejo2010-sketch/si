// Vigilante: al cierre de cada vela descarga los datos, analiza con los modelos, guarda la señal y avisa.
//
// Garantías:
//  - Una vela se procesa una sola vez (clave única en la base de datos), también tras un reinicio.
//  - La señal, el estado de los avisos y el aviso se guardan en una sola transacción.
//  - Si el servicio estuvo parado, procesa las velas perdidas para reconstruir el estado, pero solo
//    avisa de las recientes: un aviso antiguo no sirve y confunde.
//  - Un par que falla no impide procesar los demás.
const Strategy = require('../js/strategy.js');
const Models = require('../js/models.js');
const MarketData = require('../js/data.js');
const { buildAlert, telegramText } = require('./messages.js');

const CANDLES_PER_FETCH = 1000;
const CATCHUP_MAX = 48; // máximo de velas atrasadas que se reprocesan de una vez
const CONCURRENCY = 4;
const MAX_ATTEMPTS = 3; // intentos de envío de un aviso

const secOf = (interval) => MarketData.INTERVAL_SEC[interval];
/** Apertura (segundos UTC) de la vela que acaba de cerrarse en el instante `nowMs`. */
const expectedClosedTime = (nowMs, sec) => Math.floor(nowMs / 1000 / sec) * sec - sec;
/** Un aviso con más antigüedad que esto ya no es útil (1,5 velas). */
const alertMaxAgeMs = (sec) => Math.round(sec * 1000 * 1.5);

async function pool(items, size, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(workers);
}

const msg = (e) => String((e && e.message) || e || 'error').slice(0, 200);

class Watcher {
  constructor({ config, store, source, registry, notifier = null, log = () => {} }) {
    this.config = config;
    this.store = store;
    this.source = source;
    this.registry = registry;
    this.notifier = notifier;
    this.log = log;
    this.strategyCfg = { ...config.strategy };
    this.candles = new Map(); // `${par}|${temporalidad}` -> velas (para la API y el gráfico)
    this.fetching = new Map(); // descargas completas en curso
    this.predictionCache = new Map(); // opiniones de modelos remotos por vela
    this.chain = Promise.resolve();
    this.lastCycle = null;
  }

  static key(symbol, interval) {
    return `${symbol}|${interval}`;
  }

  getCandles(symbol, interval) {
    return this.candles.get(Watcher.key(symbol, interval));
  }

  /** Devuelve las velas del par, descargándolas si todavía no están en memoria. */
  async ensureCandles(symbol, interval, now) {
    const k = Watcher.key(symbol, interval);
    if (this.candles.has(k)) return this.candles.get(k);
    if (!this.fetching.has(k)) {
      const p = this.source
        .klines(symbol, interval, CANDLES_PER_FETCH, now)
        .then((c) => {
          this.candles.set(k, c);
          return c;
        })
        .finally(() => this.fetching.delete(k));
      this.fetching.set(k, p);
    }
    return this.fetching.get(k);
  }

  /** Actualiza la vela en curso (el precio en vivo) sin analizar nada. */
  async refreshLive(now) {
    const jobs = [];
    for (const interval of this.config.intervals) for (const symbol of this.config.symbols) jobs.push({ symbol, interval });
    await pool(jobs, CONCURRENCY, async ({ symbol, interval }) => {
      try {
        const have = this.candles.get(Watcher.key(symbol, interval));
        if (!have) {
          await this.ensureCandles(symbol, interval, now);
          return;
        }
        const fresh = await this.source.klines(symbol, interval, 2, now);
        this.candles.set(Watcher.key(symbol, interval), MarketData.mergeCandles(have, fresh).slice(-1200));
      } catch (e) {
        this.log('debug', `Precio en vivo de ${symbol} ${interval}: ${msg(e)}`);
      }
    });
  }

  /** Ejecuta un ciclo completo. Las llamadas se encadenan: nunca se solapan dos ciclos. */
  runCycle(nowMs) {
    const run = this.chain.then(() => this._runCycle(nowMs));
    this.chain = run.catch(() => {});
    return run;
  }

  async _runCycle(now) {
    const t0 = Date.now();
    const summary = { at: now, processed: 0, upToDate: 0, skipped: 0, failed: 0, pending: [], errors: [] };
    try {
      await this.dispatchPending(now);
    } catch (e) {
      this.log('warn', `Reintento de avisos: ${msg(e)}`);
    }

    const jobs = [];
    for (const interval of this.config.intervals) for (const symbol of this.config.symbols) jobs.push({ symbol, interval });
    await pool(jobs, CONCURRENCY, async ({ symbol, interval }) => {
      let r;
      try {
        r = await this.processPair(symbol, interval, now);
      } catch (e) {
        r = { status: 'error', error: msg(e) };
      }
      if (r.status === 'processed') summary.processed += r.processed;
      else if (r.status === 'up-to-date') summary.upToDate++;
      else if (r.status === 'pending') summary.pending.push({ symbol, interval, reason: 'sin-publicar' });
      else if (r.status === 'insufficient') summary.skipped++;
      else {
        summary.failed++;
        if (summary.errors.length < 10) summary.errors.push(`${symbol} ${interval}: ${r.error || r.status}`);
        if (r.retry) summary.pending.push({ symbol, interval, reason: 'error' });
      }
    });

    summary.durationMs = Date.now() - t0;
    this.lastCycle = summary;
    try {
      this.store.setMeta('lastCycle', JSON.stringify(summary));
    } catch (_) {
      /* el resumen es informativo */
    }
    if (summary.processed || summary.failed || summary.pending.length) {
      this.log('info', `Ciclo: ${summary.processed} velas procesadas, ${summary.upToDate} al día, ${summary.pending.length} pendientes, ${summary.failed} con error`);
    }
    return summary;
  }

  async processPair(symbol, interval, now) {
    const sec = secOf(interval);
    const expected = expectedClosedTime(now, sec);
    const last = this.store.lastProcessed(symbol, interval);
    if (last !== null && last >= expected) return { status: 'up-to-date' };

    let candles;
    try {
      candles = await this.source.klines(symbol, interval, CANDLES_PER_FETCH, now);
    } catch (e) {
      return { status: 'error', error: msg(e), retry: true }; // un corte de red suele ser pasajero: se reintenta pronto
    }
    this.candles.set(Watcher.key(symbol, interval), candles);

    const idx = Strategy.lastClosedIndex(candles);
    // El mercado aún no ha publicado la vela que acaba de cerrar: se reintentará en unos segundos.
    if (idx < 0 || candles[idx].time < expected) return { status: 'pending' };

    // Velas por procesar: las cerradas posteriores a la última guardada. Con la base vacía (primer arranque,
    // o el servicio gratuito se durmió y se borró) se reconstruyen las últimas `rebuildCandles` para
    // recuperar el estado de los avisos y el diario; de ellas, solo se avisa de las recientes.
    const cap = last === null ? this.config.rebuildCandles : CATCHUP_MAX;
    const todo = [];
    for (let i = idx; i >= 0 && todo.length < cap; i--) {
      if (last !== null && candles[i].time <= last) break;
      todo.push(i);
    }
    todo.reverse();

    let processed = 0;
    let insufficient = 0;
    for (const i of todo) {
      if (todo.length > 1) await new Promise((r) => setImmediate(r)); // no bloquear la web mientras se reconstruye
      const a = await Models.analyze(this.registry, {
        symbol,
        interval,
        candles: candles.slice(0, i + 1),
        cfg: this.strategyCfg,
        cache: this.predictionCache,
      });
      if (a.insufficient) {
        insufficient++; // al reconstruir, las velas más antiguas pueden no tener datos suficientes
        continue;
      }
      if (a.noModels) return { status: 'error', error: 'ningún modelo pudo opinar' };

      const prev = this.store.getState(symbol, interval);
      const { state, event } = Strategy.transition(prev, a, this.strategyCfg);
      const alert = this.buildAlertRow(event, symbol, interval, a, now);
      const saved = this.store.saveCycle({ symbol, interval, analysis: a, state, alert, now });
      if (!saved.inserted) continue;
      processed++;
      if (saved.alertId && alert.status === 'pending') {
        await this.deliver({ id: saved.alertId, signal: alert.signal, title: alert.title, body: alert.body }, now);
      }
    }
    if (!processed && insufficient) return { status: 'insufficient' };
    return { status: 'processed', processed };
  }

  /** Decide si una transición genera aviso y con qué estado de entrega. */
  buildAlertRow(event, symbol, interval, a, now) {
    if (!event) return null;
    if (event === 'avoid' && !this.config.alertAvoid) return null;
    const sec = secOf(interval);
    const built = buildAlert(event, symbol, interval, a, { demo: this.config.dataSource === 'demo' });
    const fresh = now - (a.time + sec) * 1000 <= alertMaxAgeMs(sec);
    if (!fresh) return { ...built, status: 'suppressed', reason: 'antiguo' };
    return { ...built, status: this.notifier ? 'pending' : 'local' };
  }

  async deliver(row, now) {
    if (!this.notifier) return;
    try {
      await this.notifier.send(telegramText(row, { publicUrl: this.config.publicUrl }));
      this.store.markAlert(row.id, { status: 'sent', sentAt: now });
    } catch (e) {
      this.store.markAlert(row.id, { status: 'failed', reason: msg(e) });
      this.log('warn', `No se pudo enviar el aviso ${row.id}: ${msg(e)}`);
    }
  }

  /** Reintenta los avisos que fallaron, mientras sigan siendo recientes. */
  async dispatchPending(now) {
    if (!this.notifier) return;
    for (const row of this.store.pendingAlerts(MAX_ATTEMPTS)) {
      if (now - row.createdAt > alertMaxAgeMs(secOf(row.interval))) {
        this.store.markAlert(row.id, { status: 'suppressed', reason: 'caducado', attempted: false });
        continue;
      }
      await this.deliver(row, now);
    }
  }
}

module.exports = { Watcher, expectedClosedTime, alertMaxAgeMs, CATCHUP_MAX };
