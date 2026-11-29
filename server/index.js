// Punto de entrada del servidor: vigilante horario, API de lectura, web y avisos.
//
//   npm start                     servidor completo (datos de Binance)
//   DATA_SOURCE=demo npm start    con precios simulados, sin conexión
const http = require('node:http');
const { parseConfig } = require('./config.js');
const { Store } = require('./store.js');
const { Watcher } = require('./watcher.js');
const { Scheduler } = require('./scheduler.js');
const { createApi } = require('./api.js');
const { createTelegramNotifier } = require('./notifier.js');
const { startKeepAlive } = require('./keepalive.js');
const { createCopyWatch } = require('./copywatch.js');
const Models = require('../js/models.js');
const MarketData = require('../js/data.js');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function makeLogger(level = 'info') {
  const min = LEVELS[level] || LEVELS.info;
  return (lvl, text) => {
    if ((LEVELS[lvl] || LEVELS.info) < min) return;
    const line = `${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} ${text}`;
    (lvl === 'error' || lvl === 'warn' ? console.error : console.log)(line);
  };
}

const binanceSource = () => ({ name: 'binance', klines: (symbol, interval, limit, now) => MarketData.fetchKlines(symbol, interval, limit, { now }) });
const demoSource = () => ({ name: 'demo', klines: async (symbol, interval, limit, now) => MarketData.demoKlines(symbol, interval, limit, now) });

/** Modelos del servidor: las reglas de tendencia y los servidores de modelos remotos configurados. */
function buildRegistry(config) {
  const reg = Models.createRegistry();
  reg.register(Models.rulesModel);
  for (const m of config.remoteModels) {
    reg.register(Models.remoteModel({ id: m.id, name: m.name, url: m.url, version: m.version, intervals: m.intervals }), { weight: m.weight });
  }
  return reg;
}

/**
 * Crea el servidor sin arrancarlo. Las dependencias (fuente de datos, notificador, reloj) se pueden
 * sustituir, lo que permite probarlo entero con un reloj simulado.
 */
function createApp(config, { source, notifier, now = Date.now, log, keepAliveDeps = {}, copyFetch } = {}) {
  const logger = log || makeLogger(process.env.LOG_LEVEL);
  const store = Store.open(config.dbFile);
  const registry = buildRegistry(config);
  const src = source || (config.dataSource === 'demo' ? demoSource() : binanceSource());
  const notif = notifier !== undefined ? notifier : config.telegram ? createTelegramNotifier(config.telegram) : null;
  const watcher = new Watcher({ config, store, source: src, registry, notifier: notif, log: logger });
  const startedAt = now();
  const server = http.createServer(createApi({ config, store, watcher, startedAt, now, log: logger }));
  const scheduler = new Scheduler({ intervals: config.intervals, delaySec: config.cycleDelaySec, runCycle: (t) => watcher.runCycle(t), now, log: logger });
  let liveTimer = null;
  let keepAlive = null;
  // Copytrading: solo tiene sentido con Telegram (es para avisar con la web cerrada).
  const copyWatch =
    config.copy && notif
      ? createCopyWatch({
          ...config.copy,
          notifier: notif,
          log: logger,
          fetchImpl: copyFetch,
          solPrice: async () => {
            const cs = watcher.getCandles('SOLUSDT', config.intervals[0]);
            if (cs && cs.length) return cs[cs.length - 1].close;
            const k = await MarketData.fetchKlines('SOLUSDT', '15m', 1);
            return k.length ? k[k.length - 1].close : null;
          },
        })
      : null;

  return {
    config,
    store,
    watcher,
    scheduler,
    server,
    registry,
    copyWatch,
    address: () => server.address(),

    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, resolve);
      });
      scheduler.start();
      if (config.keepAlive) keepAlive = startKeepAlive({ ...config.keepAlive, log: logger, ...keepAliveDeps });
      if (copyWatch) copyWatch.start();
      if (config.liveRefreshSec > 0) {
        liveTimer = setInterval(() => watcher.refreshLive(now()).catch(() => {}), config.liveRefreshSec * 1000);
        liveTimer.unref();
      }
    },

    async stop() {
      scheduler.stop();
      if (liveTimer) clearInterval(liveTimer);
      if (keepAlive) keepAlive.stop();
      if (copyWatch) await copyWatch.stop();
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (server.closeAllConnections) server.closeAllConnections();
      });
      await watcher.chain; // deja terminar el ciclo en curso
      store.close();
    },
  };
}

async function main() {
  let config;
  try {
    config = parseConfig();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  const log = makeLogger(process.env.LOG_LEVEL);
  const app = createApp(config, { log });
  try {
    await app.start();
  } catch (e) {
    console.error(`No se pudo arrancar el servidor: ${e.message}`);
    process.exit(1);
  }
  const addr = app.address();
  log('info', `Radar de trading en http://${config.host === '127.0.0.1' ? 'localhost' : config.host}:${addr.port}`);
  log('info', `Datos: ${config.dataSource}. Pares: ${config.symbols.join(', ')}. Temporalidades: ${config.intervals.join(', ')}.`);
  log('info', `Telegram: ${config.telegram ? 'activado' : 'sin configurar (los avisos solo se ven en la web)'}. Modelos remotos: ${config.remoteModels.length}.`);
  log(config.auth ? 'info' : 'warn', config.auth ? `Acceso protegido con contraseña (sesión de ${config.auth.sessionDays} días).` : 'Acceso SIN contraseña: cualquiera con la dirección ve la web y la API. Define APP_PASSWORD para protegerlo.');
  log('info', `Base de datos: ${config.dbFile}`);
  if (config.copy) log(config.telegram ? 'info' : 'warn', config.telegram ? `Copytrading: avisa por Telegram de ${config.copy.wallets.length} billetera(s) cada ${config.copy.everySec} s.` : 'Copytrading: COPY_WALLETS está definido pero Telegram no, así que no hay a dónde avisar.');
  log('info', config.keepAlive ? `Mantener despierto: se visita a sí mismo cada ${config.keepAlive.everyMin} min (${config.keepAlive.url}).` : 'Mantener despierto: desactivado.');

  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    log('info', `${signal} recibido: parando…`);
    const force = setTimeout(() => process.exit(1), 10000);
    force.unref();
    app.stop().then(() => process.exit(0), () => process.exit(1));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { createApp, buildRegistry, makeLogger };

if (require.main === module) main();
