// Configuración del servidor, leída de variables de entorno.
// Los secretos (token de Telegram) solo viven en el entorno: nunca en el repositorio ni en los registros.
const path = require('node:path');
const MarketData = require('../js/data.js');
const Strategy = require('../js/strategy.js');

// Principales y memecoins que cotizan en Binance al contado. Las memecoins solo de Solana (DEX) las sigue la web.
const DEFAULT_SYMBOLS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'ADAUSDT', 'DOGEUSDT', 'LINKUSDT', 'AVAXUSDT', 'SUIUSDT',
  'PEPEUSDT', 'SHIBUSDT', 'BONKUSDT', 'WIFUSDT', 'FLOKIUSDT', 'PENGUUSDT', 'TRUMPUSDT', 'PNUTUSDT',
];
const MODEL_ID_RE = /^[a-z0-9-]{1,40}$/;

const list = (v) => String(v).split(',').map((x) => x.trim()).filter(Boolean);

/** Convierte las variables de entorno en una configuración validada. Lanza un error con todos los problemas. */
function parseConfig(env = process.env) {
  const errors = [];
  const num = (name, def, lo, hi) => {
    if (env[name] === undefined || env[name] === '') return def;
    const n = Number(env[name]);
    if (!Number.isFinite(n) || n < lo || n > hi) {
      errors.push(`${name} debe ser un número entre ${lo} y ${hi} (recibido: "${env[name]}")`);
      return def;
    }
    return n;
  };
  const bool = (name, def) => (env[name] === undefined || env[name] === '' ? def : !/^(0|false|no|off)$/i.test(env[name]));

  const symbols = env.SYMBOLS ? list(env.SYMBOLS).map((s) => s.toUpperCase()) : DEFAULT_SYMBOLS.slice();
  for (const s of symbols) if (!MarketData.SYMBOL_RE.test(s)) errors.push(`SYMBOLS contiene un par no válido: "${s}"`);
  if (!symbols.length) errors.push('SYMBOLS no puede estar vacío');
  if (symbols.length > 30) errors.push('SYMBOLS admite como máximo 30 pares');

  const intervals = env.INTERVALS ? list(env.INTERVALS) : ['1h'];
  for (const i of intervals) if (!MarketData.INTERVAL_SEC[i]) errors.push(`INTERVALS contiene una temporalidad no válida: "${i}" (usa 15m, 1h, 4h o 1d)`);
  if (!intervals.length) errors.push('INTERVALS no puede estar vacío');

  const dataSource = (env.DATA_SOURCE || 'binance').toLowerCase();
  if (!['binance', 'demo'].includes(dataSource)) errors.push(`DATA_SOURCE debe ser "binance" o "demo" (recibido: "${env.DATA_SOURCE}")`);

  let remoteModels = [];
  if (env.REMOTE_MODELS) {
    try {
      const parsed = JSON.parse(env.REMOTE_MODELS);
      if (!Array.isArray(parsed)) throw new Error('debe ser una lista');
      remoteModels = parsed.map((m, k) => {
        if (!m || !MODEL_ID_RE.test(m.id || '') || !/^https?:\/\//i.test(m.url || '')) throw new Error(`el modelo ${k + 1} necesita "id" (minúsculas, números y guiones) y "url" http(s)`);
        return {
          id: m.id,
          name: String(m.name || m.id).slice(0, 40),
          url: String(m.url),
          version: String(m.version || 'remoto').slice(0, 20),
          weight: Number.isFinite(Number(m.weight)) ? Math.min(5, Math.max(0, Number(m.weight))) : 1,
          intervals: Array.isArray(m.intervals) ? m.intervals.map(String) : undefined,
        };
      });
    } catch (e) {
      errors.push(`REMOTE_MODELS no es válido: ${e.message}`);
    }
  }

  const token = (env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (env.TELEGRAM_CHAT_ID || '').trim();
  if ((token && !chatId) || (!token && chatId)) errors.push('Para Telegram hacen falta TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID a la vez');

  const password = env.APP_PASSWORD === undefined ? '' : String(env.APP_PASSWORD);
  if (password && password.length < 10) errors.push('APP_PASSWORD debe tener al menos 10 caracteres');
  if (password && password.length > 200) errors.push('APP_PASSWORD admite como máximo 200 caracteres');

  let copyWallets = [];
  try {
    copyWallets = require('./copywatch.js').parseWallets(env.COPY_WALLETS);
    if (copyWallets.length > 15) errors.push('COPY_WALLETS admite como máximo 15 billeteras');
  } catch (e) {
    errors.push(e.message);
  }
  const copyRpc = (env.COPY_RPC_URL || '').trim();
  if (copyRpc && !/^https:[/][/][^\s]+$/i.test(copyRpc)) errors.push('COPY_RPC_URL debe ser una dirección https');

  // Los números se leen (y validan) antes de comprobar los errores: así se informa de todos a la vez.
  const numbers = {
    port: num('PORT', 8080, 0, 65535),
    cycleDelaySec: num('CYCLE_DELAY_SEC', 5, 0, 600),
    liveRefreshSec: num('LIVE_REFRESH_SEC', 60, 0, 3600),
    enterScore: num('ENTER_SCORE', 45, 20, 90),
    rebuildCandles: num('REBUILD_CANDLES', 120, 1, 500),
    keepAliveMin: num('KEEP_ALIVE_MIN', 10, 1, 14),
    atrStop: num('ATR_STOP', 1.5, 0.5, 5),
    atrTarget: num('ATR_TARGET', 3, 1, 10),
    sessionDays: num('SESSION_DAYS', 30, 1, 90),
    copyPollSec: num('COPY_POLL_SEC', 60, 20, 600),
  };

  // Mantener despierto el servicio gratuito de Render: se visita a sí mismo por su dirección pública.
  const keepAliveUrl = (env.KEEP_ALIVE_URL || env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  if (keepAliveUrl && !/^https?:\/\/[^\s]+$/i.test(keepAliveUrl)) errors.push(`KEEP_ALIVE_URL debe ser una dirección http(s) (recibido: "${keepAliveUrl}")`);
  const keepAlive = keepAliveUrl && bool('KEEP_ALIVE', true) ? { url: keepAliveUrl, everyMin: numbers.keepAliveMin } : null;

  if (errors.length) throw new Error(`Configuración no válida:\n  - ${errors.join('\n  - ')}`);

  const dataDir = path.resolve(env.DATA_DIR || 'data');
  return {
    port: numbers.port,
    host: env.HOST || (env.RENDER ? '0.0.0.0' : '127.0.0.1'),
    dataDir,
    dbFile: path.join(dataDir, 'radar.sqlite'),
    symbols,
    intervals,
    dataSource,
    cycleDelaySec: numbers.cycleDelaySec,
    liveRefreshSec: numbers.liveRefreshSec,
    rebuildCandles: numbers.rebuildCandles,
    keepAlive,
    alertAvoid: bool('ALERT_AVOID', false), // los avisos de "no entres" oscilan cerca del umbral y por Telegram serían ruido
    strategy: { enterScore: numbers.enterScore, atrStop: numbers.atrStop, atrTarget: numbers.atrTarget },
    telegram: token ? { token, chatId } : null,
    remoteModels,
    publicUrl: (env.PUBLIC_URL || '').trim().replace(/\/+$/, ''),
    corsOrigin: (env.CORS_ORIGIN || '').trim(),
    // Contraseña de acceso (null = web y API abiertas). Nunca aparece en publicConfig.
    auth: password ? { password, sessionDays: numbers.sessionDays, secret: (env.SESSION_SECRET || '').trim() } : null,
    // Detrás del proxy de Render, la dirección del cliente y el protocolo vienen en X-Forwarded-*.
    trustProxy: bool('TRUST_PROXY', !!env.RENDER),
    // Copytrading: billeteras a vigilar para avisar por Telegram. La dirección RPC puede llevar una clave: no se muestra.
    copy: copyWallets.length ? { wallets: copyWallets, rpcUrl: copyRpc || 'https://api.mainnet-beta.solana.com', everySec: numbers.copyPollSec } : null,
  };
}

/** Versión de la configuración apta para mostrar (sin secretos). */
function publicConfig(cfg) {
  return {
    symbols: cfg.symbols,
    intervals: cfg.intervals,
    dataSource: cfg.dataSource,
    enterScore: cfg.strategy.enterScore,
    atrStop: cfg.strategy.atrStop,
    atrTarget: cfg.strategy.atrTarget,
    avoidScore: Strategy.DEFAULTS.avoidScore,
    telegram: !!cfg.telegram,
    auth: !!cfg.auth,
    copyWallets: cfg.copy ? cfg.copy.wallets.map((w) => w.name) : [],
    remoteModels: cfg.remoteModels.map((m) => ({ id: m.id, name: m.name, version: m.version, intervals: m.intervals })),
  };
}

module.exports = { parseConfig, publicConfig, DEFAULT_SYMBOLS };
