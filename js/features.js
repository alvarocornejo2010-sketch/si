/*
 * Features y etiquetas para modelos.
 *
 * Es la ÚNICA definición de "qué ve un modelo". El mismo código sirve para
 * generar el dataset de entrenamiento y para alimentar al modelo en vivo, así
 * no hay desfase entre lo que aprendió y lo que recibe al operar.
 *
 * Reglas:
 *  - Cada feature de la vela i usa solo datos hasta i (sin mirar al futuro).
 *  - Son independientes de la escala del precio: sirven para BTC y para DOGE.
 *  - Si cambias el orden, el significado o las fórmulas, sube VERSION: un modelo
 *    entrenado con otra versión no debe recibir estos datos.
 *
 * Las ETIQUETAS (tripleBarrier) sí usan el futuro, porque son la "respuesta" que
 * el modelo debe aprender. Nunca se usan para decidir en vivo.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./strategy.js'));
  else root.Features = factory(root.Strategy);
})(typeof self !== 'undefined' ? self : this, function (Strategy) {
  'use strict';

  const VERSION = 1;

  const NAMES = [
    'ret_1', // rendimiento logarítmico de 1 vela
    'ret_3',
    'ret_12',
    'ret_24',
    'atr_pct', // ATR / precio
    'ema20_dist', // (precio - EMA20) / ATR
    'ema50_dist',
    'ema200_dist',
    'ema20_50', // (EMA20 - EMA50) / ATR
    'ema50_slope', // (EMA50 ahora - EMA50 hace 5 velas) / ATR
    'rsi', // (RSI - 50) / 50, entre -1 y 1
    'macd_hist', // histograma MACD / ATR
    'macd_hist_delta', // cambio del histograma en la última vela / ATR
    'bb_pctb', // posición dentro de las bandas de Bollinger
    'bb_width', // ancho de las bandas / media
    'adx', // ADX / 100
    'di_diff', // (+DI - -DI) / 100
    'rel_volume', // volumen / media de 20 velas
    'body', // (cierre - apertura) / ATR
    'upper_wick', // mecha superior / ATR
    'lower_wick', // mecha inferior / ATR
    'hour_sin', // hora UTC del día, codificada en círculo
    'hour_cos',
    'dow_sin', // día de la semana UTC, codificado en círculo
    'dow_cos',
  ];

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const isBad = (v) => v === undefined || Number.isNaN(v) || !Number.isFinite(v);

  /**
   * Vector de features de la vela i, o null si todavía no hay datos suficientes.
   * `ind` es el resultado de Strategy.indicators(candles).
   */
  function featuresAt(ind, candles, i) {
    if (i < 24) return null;
    const c = candles[i];
    const atr = ind.atr[i];
    const base = [
      atr, ind.ema20[i], ind.ema50[i], ind.ema200[i], ind.ema50[i - 5], ind.rsi[i],
      ind.macd.hist[i], ind.macd.hist[i - 1], ind.bb.pctB[i], ind.bb.upper[i], ind.bb.lower[i], ind.bb.mid[i],
      ind.adx.adx[i], ind.adx.plusDI[i], ind.adx.minusDI[i], ind.volSma[i],
    ];
    if (base.some(isBad) || !(atr > 0) || !(c.close > 0) || !(ind.volSma[i] > 0)) return null;

    const lr = (k) => Math.log(c.close / candles[i - k].close);
    const d = new Date(c.time * 1000);
    const hour = d.getUTCHours() + d.getUTCMinutes() / 60;
    const dow = d.getUTCDay();
    const wickTop = c.high - Math.max(c.open, c.close);
    const wickBottom = Math.min(c.open, c.close) - c.low;

    const out = [
      lr(1),
      lr(3),
      lr(12),
      lr(24),
      atr / c.close,
      clamp((c.close - ind.ema20[i]) / atr, -10, 10),
      clamp((c.close - ind.ema50[i]) / atr, -15, 15),
      clamp((c.close - ind.ema200[i]) / atr, -30, 30),
      clamp((ind.ema20[i] - ind.ema50[i]) / atr, -10, 10),
      clamp((ind.ema50[i] - ind.ema50[i - 5]) / atr, -5, 5),
      (ind.rsi[i] - 50) / 50,
      clamp(ind.macd.hist[i] / atr, -5, 5),
      clamp((ind.macd.hist[i] - ind.macd.hist[i - 1]) / atr, -5, 5),
      clamp(ind.bb.pctB[i], -0.5, 1.5),
      (ind.bb.upper[i] - ind.bb.lower[i]) / ind.bb.mid[i],
      ind.adx.adx[i] / 100,
      (ind.adx.plusDI[i] - ind.adx.minusDI[i]) / 100,
      clamp(c.volume / ind.volSma[i], 0, 5),
      clamp((c.close - c.open) / atr, -5, 5),
      clamp(wickTop / atr, 0, 5),
      clamp(wickBottom / atr, 0, 5),
      Math.sin((2 * Math.PI * hour) / 24),
      Math.cos((2 * Math.PI * hour) / 24),
      Math.sin((2 * Math.PI * dow) / 7),
      Math.cos((2 * Math.PI * dow) / 7),
    ];
    return out.some(isBad) ? null : out;
  }

  /**
   * Etiqueta de la "triple barrera" para una entrada tras la vela i.
   *
   * Simula lo mismo que el backtest: entra a la apertura de i+1, con stop y objetivo en
   * múltiplos del ATR de la vela i, y mira qué se toca primero dentro de `horizon` velas.
   *
   *   label 1 = objetivo alcanzado antes que el stop
   *   label 0 = stop primero (si caben ambos en una vela, gana el stop), o ninguno a tiempo
   *   r       = resultado en múltiplos del riesgo inicial (+2 objetivo, -1 stop; huecos incluidos)
   *
   * Devuelve null si no hay futuro suficiente para etiquetar todavía.
   */
  function tripleBarrier(candles, ind, i, opts = {}) {
    const { stopAtr = 1.5, targetAtr = 3, horizon = 48 } = opts;
    const atr = ind.atr[i];
    if (!(atr > 0) || i + horizon > candles.length - 1) return null;
    const entry = candles[i + 1].open;
    const stop = entry - stopAtr * atr;
    const target = entry + targetAtr * atr;
    const risk = entry - stop;
    for (let j = i + 1; j <= i + horizon; j++) {
      const c = candles[j];
      if (c.low <= stop) return { label: 0, outcome: 'stop', r: (Math.min(c.open, stop) - entry) / risk, bars: j - i };
      if (c.high >= target) return { label: 1, outcome: 'target', r: (Math.max(c.open, target) - entry) / risk, bars: j - i };
    }
    return { label: 0, outcome: 'timeout', r: (candles[i + horizon].close - entry) / risk, bars: horizon };
  }

  /**
   * Dataset completo para entrenar: una fila por vela cerrada con features y etiqueta.
   * Devuelve también la configuración de la etiqueta, que debe guardarse junto al modelo.
   */
  function buildDataset(allCandles, opts = {}) {
    const labelCfg = { stopAtr: opts.stopAtr ?? 1.5, targetAtr: opts.targetAtr ?? 3, horizon: opts.horizon ?? 48 };
    const candles = allCandles.filter((c) => c.closed !== false);
    const ind = Strategy.indicators(candles);
    const rows = [];
    for (let i = 0; i < candles.length; i++) {
      const features = featuresAt(ind, candles, i);
      if (!features) continue;
      const lab = tripleBarrier(candles, ind, i, labelCfg);
      if (!lab) continue;
      rows.push({ time: candles[i].time, close: candles[i].close, features, label: lab.label, outcome: lab.outcome, r: lab.r });
    }
    return { featuresVersion: VERSION, names: NAMES.slice(), label: labelCfg, rows };
  }

  /** CSV con cabecera: time, close, <features>, label, outcome, r. */
  function toCSV(ds) {
    const head = ['time', 'close', ...ds.names, 'label', 'outcome', 'r'].join(',');
    const lines = ds.rows.map((r) => [r.time, r.close, ...r.features, r.label, r.outcome, r.r].join(','));
    return [head, ...lines].join('\n') + '\n';
  }

  return { VERSION, NAMES, featuresAt, tripleBarrier, buildDataset, toCSV };
});
