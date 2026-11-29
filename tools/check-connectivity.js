#!/usr/bin/env node
// Comprueba desde ESTA máquina qué fuentes de datos de mercado responden.
//
//   node tools/check-connectivity.js
//
// Ejecútalo primero en tu ordenador (para saber si Binance responde en tu país o red) y después
// en el servidor donde vaya a vivir la app: Binance bloquea por ubicación de la IP (HTTP 451) y
// los servidores en la nube a veces usan IP que Binance considera restringidas.
//
// También comprueba DexScreener y GeckoTerminal (memecoins de Solana) y que cada contrato de la lista de la web
// devuelve la moneda esperada.
//
// Devuelve código 0 si al menos una dirección de Binance responde, y 2 si ninguna lo hace.
const MarketData = require('../js/data.js');
const Dex = require('../js/dex.js');

const TIMEOUT_MS = 8000;
const isArr = Array.isArray;

function binanceChecks() {
  return MarketData.HOSTS.map((host) => ({
    group: 'binance',
    name: host.replace('https://', ''),
    url: `${host}/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=2`,
    valid: (j) => isArr(j) && j.length > 0 && isArr(j[0]) && j[0].length >= 6,
  }));
}

// Alternativas solo para diagnóstico: la app todavía no las usa como fuente de datos.
function alternativeChecks() {
  return [
    {
      group: 'alternativa',
      name: 'Kraken',
      url: 'https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=60',
      valid: (j) => j && isArr(j.error) && j.error.length === 0 && j.result && Object.values(j.result).some((v) => isArr(v) && v.length > 0),
    },
    {
      group: 'alternativa',
      name: 'Coinbase',
      url: 'https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=3600',
      valid: (j) => isArr(j) && j.length > 0 && isArr(j[0]),
    },
    {
      group: 'alternativa',
      name: 'Bybit',
      url: 'https://api.bybit.com/v5/market/kline?category=spot&symbol=BTCUSDT&interval=60&limit=2',
      valid: (j) => j && j.retCode === 0 && j.result && isArr(j.result.list) && j.result.list.length > 0,
    },
    {
      group: 'alternativa',
      name: 'OKX',
      url: 'https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=1H&limit=2',
      valid: (j) => j && j.code === '0' && isArr(j.data) && j.data.length > 0,
    },
  ];
}

// Memecoins de Solana: DexScreener (precio y liquidez) para cada contrato de la lista, y GeckoTerminal (velas).
function memecoinChecks() {
  const checks = Dex.DEFAULT_TOKENS.map((t) => ({
    group: 'memecoins',
    name: `DexScreener ${t.symbol}`,
    url: `https://api.dexscreener.com/tokens/v1/solana/${t.mint}`,
    okNote: 'precio y liquidez OK, el contrato es esa moneda',
    valid: (j) => {
      const best = Dex.bestByMint(isArr(j) ? j : j && j.pairs, [t.mint])[t.mint];
      return !!best && best.symbol.toUpperCase() === t.symbol.toUpperCase();
    },
  }));
  checks.push({
    group: 'memecoins',
    name: 'GeckoTerminal',
    url: `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${Dex.DEFAULT_TOKENS[0].mint}/pools`,
    okNote: 'responde (velas de memecoins)',
    valid: (j) => j && isArr(j.data) && j.data.length > 0 && j.data[0].attributes && typeof j.data[0].attributes.address === 'string',
  });
  return checks;
}

const STATUS_NOTES = {
  451: 'bloqueado por ubicación (HTTP 451)',
  403: 'acceso denegado (HTTP 403): suele ser bloqueo por IP o región',
  429: 'demasiadas peticiones (HTTP 429)',
  418: 'IP bloqueada temporalmente por exceso de peticiones (HTTP 418)',
};

async function checkOne(check, fetchImpl, timeoutMs) {
  const t0 = Date.now();
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  const out = { group: check.group, name: check.name, ok: false, status: null, ms: 0, note: '' };
  try {
    const res = await fetchImpl(check.url, ctrl ? { signal: ctrl.signal, headers: { Accept: 'application/json' } } : undefined);
    out.status = res.status;
    if (!res.ok) {
      out.note = STATUS_NOTES[res.status] || `HTTP ${res.status}`;
    } else {
      let json = null;
      try {
        json = await res.json();
      } catch (_) {
        /* cuerpo no JSON */
      }
      out.ok = !!check.valid(json);
      out.note = out.ok ? check.okNote || 'devuelve velas' : check.group === 'memecoins' ? 'responde, pero sin esa moneda o con otro símbolo' : 'responde, pero con un formato inesperado';
    }
  } catch (e) {
    out.note = e && e.name === 'AbortError' ? `sin respuesta en ${timeoutMs / 1000} s` : `sin conexión (${(e && e.cause && e.cause.code) || (e && e.message) || 'error'})`;
  } finally {
    if (timer) clearTimeout(timer);
    out.ms = Date.now() - t0;
  }
  return out;
}

async function runChecks({ fetch: fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const checks = [...binanceChecks(), ...alternativeChecks(), ...memecoinChecks()];
  return Promise.all(checks.map((c) => checkOne(c, fetchImpl, timeoutMs)));
}

/** Interpreta los resultados y dice qué hacer. */
function summarize(results) {
  const bin = results.filter((r) => r.group === 'binance');
  const okBin = bin.filter((r) => r.ok);
  const okAlt = results.filter((r) => r.group === 'alternativa' && r.ok).map((r) => r.name);
  const lines = [];
  let code = 0;
  if (okBin.length && okBin[0].name === bin[0].name) {
    lines.push(`Binance responde. La app usará ${okBin[0].name}.`);
  } else if (okBin.length) {
    lines.push(`Binance responde solo por: ${okBin.map((r) => r.name).join(', ')}.`);
    if (okBin.every((r) => r.name.includes('binance.us'))) {
      lines.push('Ojo: api.binance.us es otro mercado (Binance.US): sirve para probar, pero no para entrenar modelos con datos de Binance.com.');
    }
  } else {
    code = 2;
    lines.push('Ninguna dirección de Binance responde desde esta máquina.');
    if (bin.some((r) => r.status === 451)) {
      lines.push('HTTP 451 significa que Binance considera restringida la ubicación de la IP. Prueba otra región del servidor o una fuente alternativa.');
    } else if (bin.every((r) => r.status === null)) {
      lines.push('No hay conexión con Binance: revisa tu red, un cortafuegos o un proxy.');
    }
  }
  lines.push(okAlt.length ? `Alternativas que responden: ${okAlt.join(', ')}.` : 'Ninguna de las alternativas de prueba responde.');
  const meme = results.filter((r) => r.group === 'memecoins');
  if (meme.length) {
    const dex = meme.filter((r) => r.name.startsWith('DexScreener'));
    const gecko = meme.find((r) => r.name === 'GeckoTerminal');
    const bad = dex.filter((r) => !r.ok && r.status === 200).map((r) => r.name.replace('DexScreener ', ''));
    if (dex.every((r) => r.status === null)) lines.push('DexScreener no responde: la web no podrá mostrar memecoins de Solana desde esta red.');
    else lines.push(`Memecoins: ${dex.filter((r) => r.ok).length} de ${dex.length} contratos verificados en DexScreener.${bad.length ? ` Revisa: ${bad.join(', ')}.` : ''}`);
    if (gecko && !gecko.ok) lines.push('GeckoTerminal no responde bien: las memecoins tendrán precio, pero no gráfico ni análisis.');
  }
  return { code, lines };
}

function format(results) {
  const pad = (s, n) => String(s).padEnd(n);
  const rows = results.map((r) => `  ${r.ok ? 'OK ' : 'NO '} ${pad(r.name, 26)} ${pad(r.status ?? '-', 4)} ${pad(`${r.ms} ms`, 9)} ${r.note}`);
  const of = (g) => rows.filter((_, i) => results[i].group === g);
  const out = ['Binance', ...of('binance'), '', 'Alternativas (solo diagnóstico)', ...of('alternativa')];
  if (of('memecoins').length) out.push('', 'Memecoins de Solana', ...of('memecoins'));
  return out.join('\n');
}

module.exports = { runChecks, summarize, format, binanceChecks, alternativeChecks, memecoinChecks };

if (require.main === module) {
  runChecks().then((results) => {
    console.log(format(results));
    const { code, lines } = summarize(results);
    console.log('\n' + lines.join('\n'));
    process.exit(code);
  });
}
