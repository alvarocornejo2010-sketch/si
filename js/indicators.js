/*
 * Indicadores técnicos. Funciones puras: reciben arrays y devuelven arrays
 * del mismo largo (NaN mientras no hay datos suficientes).
 *
 * Importante para el backtest: el valor en la posición i solo depende de los
 * datos hasta i. Nunca mira hacia adelante.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TA = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const nans = (n) => new Array(n).fill(NaN);
  const isNum = (v) => typeof v === 'number' && !Number.isNaN(v);

  /** Media móvil simple. */
  function sma(values, period) {
    const out = nans(values.length);
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
      sum += values[i];
      if (i >= period) sum -= values[i - period];
      if (i >= period - 1) out[i] = sum / period;
    }
    return out;
  }

  /**
   * Media móvil exponencial. Se inicia con la SMA de los primeros `period`
   * valores válidos (convención de TA-Lib). Ignora los NaN iniciales, así que
   * sirve también para suavizar la línea MACD.
   */
  function ema(values, period) {
    const out = nans(values.length);
    const start = values.findIndex(isNum);
    if (start < 0 || values.length - start < period) return out;
    const k = 2 / (period + 1);
    let sum = 0;
    for (let i = start; i < start + period; i++) sum += values[i];
    let prev = sum / period;
    out[start + period - 1] = prev;
    for (let i = start + period; i < values.length; i++) {
      prev = values[i] * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  }

  const rsiValue = (avgGain, avgLoss) =>
    avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);

  /** RSI con suavizado de Wilder. */
  function rsi(closes, period = 14) {
    const out = nans(closes.length);
    if (closes.length <= period) return out;
    let gain = 0;
    let loss = 0;
    for (let i = 1; i <= period; i++) {
      const d = closes[i] - closes[i - 1];
      if (d >= 0) gain += d;
      else loss -= d;
    }
    let avgGain = gain / period;
    let avgLoss = loss / period;
    out[period] = rsiValue(avgGain, avgLoss);
    for (let i = period + 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      avgGain = (avgGain * (period - 1) + (d > 0 ? d : 0)) / period;
      avgLoss = (avgLoss * (period - 1) + (d < 0 ? -d : 0)) / period;
      out[i] = rsiValue(avgGain, avgLoss);
    }
    return out;
  }

  /** MACD clásico (12, 26, 9): línea, señal e histograma. */
  function macd(closes, fast = 12, slow = 26, signalPeriod = 9) {
    const emaFast = ema(closes, fast);
    const emaSlow = ema(closes, slow);
    const line = closes.map((_, i) => emaFast[i] - emaSlow[i]);
    const signal = ema(line, signalPeriod);
    const hist = line.map((v, i) => v - signal[i]);
    return { line, signal, hist };
  }

  /** Bandas de Bollinger (desviación estándar poblacional, como TradingView). */
  function bollinger(closes, period = 20, mult = 2) {
    const n = closes.length;
    const mid = sma(closes, period);
    const upper = nans(n);
    const lower = nans(n);
    const pctB = nans(n);
    for (let i = period - 1; i < n; i++) {
      let sq = 0;
      for (let j = i - period + 1; j <= i; j++) sq += (closes[j] - mid[i]) ** 2;
      const sd = Math.sqrt(sq / period);
      upper[i] = mid[i] + mult * sd;
      lower[i] = mid[i] - mult * sd;
      const width = upper[i] - lower[i];
      pctB[i] = width === 0 ? 0.5 : (closes[i] - lower[i]) / width;
    }
    return { upper, mid, lower, pctB };
  }

  function trueRange(high, low, close, i) {
    if (i === 0) return high[0] - low[0];
    return Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1]), Math.abs(low[i] - close[i - 1]));
  }

  /** ATR con suavizado de Wilder: el "tamaño típico" de una vela. */
  function atr(high, low, close, period = 14) {
    const n = close.length;
    const out = nans(n);
    if (n <= period) return out;
    let sum = 0;
    for (let i = 1; i <= period; i++) sum += trueRange(high, low, close, i);
    let prev = sum / period;
    out[period] = prev;
    for (let i = period + 1; i < n; i++) {
      prev = (prev * (period - 1) + trueRange(high, low, close, i)) / period;
      out[i] = prev;
    }
    return out;
  }

  /** ADX (Wilder): mide la fuerza de la tendencia, sin importar su dirección. */
  function adx(high, low, close, period = 14) {
    const n = close.length;
    const adxOut = nans(n);
    const plusDI = nans(n);
    const minusDI = nans(n);
    if (n < 2 * period) return { adx: adxOut, plusDI, minusDI };

    const dx = nans(n);
    let trS = 0;
    let plusS = 0;
    let minusS = 0;
    for (let i = 1; i < n; i++) {
      const up = high[i] - high[i - 1];
      const down = low[i - 1] - low[i];
      const plusDM = up > down && up > 0 ? up : 0;
      const minusDM = down > up && down > 0 ? down : 0;
      const tr = trueRange(high, low, close, i);
      if (i <= period) {
        trS += tr;
        plusS += plusDM;
        minusS += minusDM;
      } else {
        trS = trS - trS / period + tr;
        plusS = plusS - plusS / period + plusDM;
        minusS = minusS - minusS / period + minusDM;
      }
      if (i >= period) {
        const p = trS === 0 ? 0 : (100 * plusS) / trS;
        const m = trS === 0 ? 0 : (100 * minusS) / trS;
        plusDI[i] = p;
        minusDI[i] = m;
        dx[i] = p + m === 0 ? 0 : (100 * Math.abs(p - m)) / (p + m);
      }
    }
    let sum = 0;
    for (let i = period; i < 2 * period; i++) sum += dx[i];
    let prev = sum / period;
    adxOut[2 * period - 1] = prev;
    for (let i = 2 * period; i < n; i++) {
      prev = (prev * (period - 1) + dx[i]) / period;
      adxOut[i] = prev;
    }
    return { adx: adxOut, plusDI, minusDI };
  }

  return { sma, ema, rsi, macd, bollinger, atr, adx, trueRange };
});
