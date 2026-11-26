// Utilidades compartidas por las pruebas.
const TA = require('../js/indicators.js');

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Velas con tendencia (drift por vela) y ruido determinista. */
function trendCandles(n, { drift = 0, noise = 0.01, start = 100, seed = 1, step = 3600 } = {}) {
  const r = rng(seed);
  const out = [];
  let price = start;
  for (let i = 0; i < n; i++) {
    const open = price;
    const close = open * (1 + drift + (r() - 0.5) * 2 * noise);
    const high = Math.max(open, close) * (1 + r() * noise * 0.5);
    const low = Math.min(open, close) * (1 - r() * noise * 0.5);
    out.push({ time: 1_700_000_000 + i * step, open, high, low, close, volume: 100 + r() * 50, closed: true });
    price = close;
  }
  return out;
}

/** Vela plana: rango fijo alrededor de `price`. */
function flat(i, price = 100, half = 1, step = 3600) {
  return { time: 1_700_000_000 + i * step, open: price, high: price + half, low: price - half, close: price, volume: 100, closed: true };
}

module.exports = { TA, rng, trendCandles, flat };
