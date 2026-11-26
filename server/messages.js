// Textos de los avisos del servidor (Telegram y diario). Se escriben en español de España,
// independientes del idioma del navegador de quien los lea.
const TF_LABEL = { '15m': '15 min', '1h': '1 h', '4h': '4 h', '1d': '1 día' };
const nfs = new Map();
function nf(d) {
  if (!nfs.has(d)) nfs.set(d, new Intl.NumberFormat('es-ES', { minimumFractionDigits: d, maximumFractionDigits: d }));
  return nfs.get(d);
}
const fmtPrice = (p) => nf(p >= 100 ? 2 : p >= 1 ? 3 : p >= 0.1 ? 4 : 5).format(p);
const fmtPct = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${nf(1).format(Math.abs(v))} %`;
const fmtSigned = (v) => (v > 0 ? `+${v}` : v < 0 ? `−${Math.abs(v)}` : '0');

function pretty(symbol) {
  const m = /^(.+?)(USDT|USDC|FDUSD|BUSD|EUR|BTC|ETH|BNB|USD)$/.exec(symbol);
  return m ? `${m[1]}/${m[2]}` : symbol;
}

/**
 * Aviso para una transición de señal.
 *  entry: se cumplen las condiciones de entrada
 *  exit : una entrada abierta pierde fuerza
 *  avoid: el par pasa a Evitar
 */
function buildAlert(event, symbol, interval, a, { demo = false } = {}) {
  const name = pretty(symbol);
  const tf = TF_LABEL[interval] || interval;
  const prefix = demo ? '[Demo] ' : '';
  if (event === 'entry') {
    const p = a.plan;
    return {
      event,
      signal: 'ENTRAR',
      title: `${prefix}${name}: señal de entrada`,
      body: `Velas de ${tf}. Precio ${fmtPrice(a.price)}. Stop ${fmtPrice(p.stop)} (${fmtPct(-p.stopPct)}), objetivo ${fmtPrice(p.target)} (${fmtPct(p.targetPct)}). Puntuación ${fmtSigned(a.score)}.`,
    };
  }
  if (event === 'exit') {
    return {
      event,
      signal: 'ESPERAR',
      title: `${prefix}${name}: la entrada pierde fuerza`,
      body: `Velas de ${tf}. La puntuación bajó a ${fmtSigned(a.score)}. Si estás dentro, revisa tu salida.`,
    };
  }
  return {
    event,
    signal: 'EVITAR',
    title: `${prefix}${name}: no entres`,
    body: `Velas de ${tf}. Tendencia bajista (puntuación ${fmtSigned(a.score)}).`,
  };
}

const ICON = { ENTRAR: '🟢', ESPERAR: '🟡', EVITAR: '🔴' };

/** Texto plano para Telegram: título, detalle y, si hay, enlace al panel. */
function telegramText(alert, { publicUrl } = {}) {
  return `${ICON[alert.signal] || ''} ${alert.title}\n${alert.body}${publicUrl ? `\n${publicUrl}` : ''}`.trim();
}

module.exports = { buildAlert, telegramText, pretty, fmtPrice, fmtPct, fmtSigned, TF_LABEL };
