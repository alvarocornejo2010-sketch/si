// Utilidades para probar el servidor con un reloj simulado.
const Strategy = require('../js/strategy.js');
const Models = require('../js/models.js');
const MarketData = require('../js/data.js');
const { parseConfig } = require('../server/config.js');
const { Store } = require('../server/store.js');
const { Watcher } = require('../server/watcher.js');
const { rng } = require('./helpers.js');

const SEC = 3600;

/** Serie alineada a la cuadrícula horaria, con tramos alcistas y bajistas para que haya entradas y salidas. */
function regimeSeries(n, endOpen, { seed = 5, sec = SEC } = {}) {
  const r = rng(seed);
  const out = [];
  let price = 100;
  let regime = 1;
  let left = 150;
  for (let i = 0; i < n; i++) {
    if (left-- <= 0) {
      regime = r() < 0.5 ? 1 : -1;
      left = 50 + Math.floor(r() * 120);
    }
    const open = price;
    const close = open * (1 + regime * 0.003 + (r() - 0.5) * 0.02);
    const high = Math.max(open, close) * (1 + r() * 0.006);
    const low = Math.min(open, close) * (1 - r() * 0.006);
    out.push({ time: endOpen - (n - 1 - i) * sec, open, high, low, close, volume: 100 + r() * 60 });
    price = close;
  }
  return out;
}

/** Instante (ms) 5 segundos después del cierre de la vela k de la serie. */
const nowAt = (series, k, sec = SEC) => (series[k].time + sec) * 1000 + 5000;

/**
 * Fuente de datos que reproduce una serie: en el instante `now` devuelve las velas hasta la actual
 * (que está abierta). `stale[symbol]` = nº de llamadas que devuelven datos atrasados una vela.
 */
function scriptedSource(seriesBySymbol, { sec = SEC } = {}) {
  const stale = {};
  const calls = [];
  const failing = new Set();
  return {
    name: 'test',
    stale,
    calls,
    failing,
    async klines(symbol, interval, limit, now) {
      calls.push({ symbol, interval, limit, now });
      if (failing.has(symbol)) throw new Error(`fallo simulado de ${symbol}`);
      const series = seriesBySymbol[symbol];
      if (!series) throw new Error(`sin datos de ${symbol}`);
      const s = MarketData.INTERVAL_SEC[interval] || sec;
      let cur = Math.floor(now / 1000 / s) * s;
      if (stale[symbol] > 0) {
        stale[symbol]--;
        cur -= s; // el mercado aún no ha publicado la vela que acaba de cerrar
      }
      const j = series.findIndex((c) => c.time === cur);
      if (j < 0) throw new Error(`la serie no tiene la vela ${cur}`);
      return series.slice(Math.max(0, j - limit + 1), j + 1).map((c) => ({ ...c, closed: c.time < cur }));
    },
  };
}

function testConfig(env = {}) {
  const cfg = parseConfig({ SYMBOLS: 'AAAUSDT', INTERVALS: '1h', REBUILD_CANDLES: '1', ...env });
  return { ...cfg, dbFile: ':memory:', port: 0, host: '127.0.0.1' };
}

function makeWatcher({ series, symbols, notifier = null, env = {}, log = () => {} } = {}) {
  const syms = symbols || Object.keys(series);
  const config = testConfig({ SYMBOLS: syms.join(','), ...env });
  const store = Store.open(':memory:');
  const registry = Models.createRegistry();
  registry.register(Models.rulesModel);
  const source = scriptedSource(series);
  const watcher = new Watcher({ config, store, source, registry, notifier, log });
  return { watcher, store, source, config, registry };
}

/** Oráculo independiente: recorre las velas una a una con las mismas funciones puras y devuelve los eventos esperados. */
async function oracle(series, registry, cfg, from, to) {
  let prev = null;
  const events = [];
  for (let i = from; i <= to; i++) {
    const a = await Models.analyze(registry, { symbol: 'X', interval: '1h', candles: series.slice(0, i + 1), cfg });
    const r = Strategy.transition(prev, a, cfg);
    prev = r.state;
    if (r.event) events.push({ index: i, time: a.time, event: r.event });
  }
  return events;
}

module.exports = { SEC, regimeSeries, nowAt, scriptedSource, testConfig, makeWatcher, oracle };
