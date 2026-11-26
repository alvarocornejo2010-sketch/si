/*
 * Estrategia: seguimiento de tendencia con filtros.
 *
 * Cada vela cerrada recibe una puntuación de -100 a +100 sumando seis factores
 * (tendencia de fondo, tendencia media, precio vs. media corta, MACD, RSI y
 * volumen). Si el ADX indica mercado lateral, la puntuación se reduce.
 *
 *   puntuación >= enterScore y sin bloqueos  ->  ENTRAR
 *   puntuación <= avoidScore                 ->  EVITAR
 *   cualquier otro caso                      ->  ESPERAR
 *
 * Los parámetros son valores convencionales, NO están optimizados. Úsalos
 * junto con el backtest y sin olvidar que el pasado no garantiza nada.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./indicators.js'));
  else root.Strategy = factory(root.TA);
})(typeof self !== 'undefined' ? self : this, function (TA) {
  'use strict';

  const DEFAULTS = Object.freeze({
    enterScore: 45, // a partir de aquí se considera entrar
    avoidScore: -30, // por debajo de aquí: evitar
    exitScore: 10, // una posición virtual se cierra si baja de aquí
    requireMajorTrend: true, // no comprar bajo la EMA200
    rsiOverbought: 75, // RSI a partir del cual no se persigue el precio
    maxExtensionAtr: 3, // distancia máxima a la EMA20, medida en ATR
    adxMin: 18, // por debajo, el mercado se considera lateral
    sidewaysFactor: 0.6, // cuánto se reduce la puntuación en mercado lateral
    atrStop: 1.5, // stop = entrada - atrStop * ATR
    atrTarget: 3, // objetivo = entrada + atrTarget * ATR
    riskPct: 1, // % del capital que se arriesga por operación
    feePct: 0.1, // comisión por lado (backtest)
    slippagePct: 0.05, // deslizamiento por orden a mercado (backtest)
  });

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const isClosed = (c) => c.closed !== false;

  /** Calcula todos los indicadores que usa la estrategia. */
  function indicators(candles) {
    const closes = candles.map((c) => c.close);
    const highs = candles.map((c) => c.high);
    const lows = candles.map((c) => c.low);
    const volumes = candles.map((c) => c.volume);
    return {
      closes,
      ema20: TA.ema(closes, 20),
      ema50: TA.ema(closes, 50),
      ema200: TA.ema(closes, 200),
      rsi: TA.rsi(closes, 14),
      macd: TA.macd(closes),
      bb: TA.bollinger(closes, 20, 2),
      atr: TA.atr(highs, lows, closes, 14),
      adx: TA.adx(highs, lows, closes, 14),
      volSma: TA.sma(volumes, 20),
    };
  }

  /** Forma del RSI como factor entre -1 y +1: sano en 50-68, penaliza el extremo. */
  function rsiShape(r) {
    if (r <= 40) return -1;
    if (r <= 60) return (r - 50) / 10;
    if (r <= 68) return 1;
    if (r < 76) return 1 - (2 * (r - 68)) / 8;
    return -1;
  }

  const stateOf = (points) => (points > 0 ? 'bull' : points < 0 ? 'bear' : 'neutral');

  /**
   * Filtros de riesgo: condiciones que impiden ENTRAR aunque la puntuación sea alta.
   * Son independientes de los modelos: vetan igual venga el score de donde venga.
   */
  function filtersAt(ind, candles, i, userCfg) {
    const cfg = { ...DEFAULTS, ...userCfg };
    const close = candles[i].close;
    const ema200 = ind.ema200[i];
    const ema20 = ind.ema20[i];
    const rsi = ind.rsi[i];
    const atr = ind.atr[i];
    if ([ema200, ema20, rsi, atr].some((x) => x === undefined || Number.isNaN(x)) || !(atr > 0)) return null;
    const blockers = [];
    if (cfg.requireMajorTrend && !(close > ema200)) {
      blockers.push('El precio está bajo la media de 200: no se compra contra la tendencia de fondo.');
    }
    if (rsi >= cfg.rsiOverbought) {
      blockers.push(`RSI en ${rsi.toFixed(0)}: sobrecompra. Entrar ahora es perseguir el precio.`);
    }
    const extension = (close - ema20) / atr;
    if (extension > cfg.maxExtensionAtr) {
      blockers.push(`El precio está ${extension.toFixed(1)} ATR por encima de su media: mejor esperar un retroceso.`);
    }
    return { blockers, extension };
  }

  /** Convierte una puntuación (de las reglas o de un conjunto de modelos) en señal. */
  function decide(score, blockers, userCfg) {
    const cfg = { ...DEFAULTS, ...userCfg };
    if (score >= cfg.enterScore) return blockers.length ? 'ESPERAR' : 'ENTRAR';
    if (score <= cfg.avoidScore) return 'EVITAR';
    return 'ESPERAR';
  }

  function summarize(signal, score, blockers, userCfg) {
    const cfg = { ...DEFAULTS, ...userCfg };
    if (signal === 'ENTRAR') return 'Tendencia, impulso y fuerza están a favor. Se cumplen las condiciones de entrada.';
    if (signal === 'EVITAR') return 'Tendencia bajista y sin impulso comprador. No es momento de comprar.';
    if (score >= cfg.enterScore) return `Buena puntuación, pero hay un bloqueo: ${blockers[0]}`;
    if (score > 0) return `Aún no hay ventaja clara. Faltan ${cfg.enterScore - score} puntos para la zona de entrada.`;
    return 'Sin dirección clara. Mejor esperar.';
  }

  /**
   * Evalúa la vela `i` usando únicamente datos hasta `i`.
   * Devuelve null si todavía no hay datos suficientes para los indicadores.
   */
  function scoreAt(ind, candles, i, userCfg) {
    const cfg = { ...DEFAULTS, ...userCfg };
    const c = candles[i];
    const v = {
      ema20: ind.ema20[i],
      ema50: ind.ema50[i],
      ema200: ind.ema200[i],
      rsi: ind.rsi[i],
      macdHist: ind.macd.hist[i],
      macdHistPrev: ind.macd.hist[i - 1],
      atr: ind.atr[i],
      adx: ind.adx.adx[i],
      volSma: ind.volSma[i],
      pctB: ind.bb.pctB[i],
    };
    if (i < 1 || Object.values(v).some((x) => Number.isNaN(x) || x === undefined)) return null;

    const close = c.close;
    const factors = [];

    // 1. Tendencia de fondo (EMA200)
    const above200 = close > v.ema200;
    factors.push({
      id: 'trend200',
      label: 'Tendencia de fondo',
      max: 25,
      points: above200 ? 25 : -25,
      detail: above200
        ? 'El precio está sobre la media de 200 velas.'
        : 'El precio está bajo la media de 200 velas.',
    });

    // 2. Tendencia media (EMA20 vs EMA50)
    const midUp = v.ema20 > v.ema50;
    factors.push({
      id: 'trendMid',
      label: 'Tendencia media',
      max: 20,
      points: midUp ? 20 : -20,
      detail: midUp
        ? 'La media de 20 está sobre la de 50: la tendencia reciente sube.'
        : 'La media de 20 está bajo la de 50: la tendencia reciente baja.',
    });

    // 3. Precio vs. media corta
    const aboveShort = close > v.ema20;
    factors.push({
      id: 'priceShort',
      label: 'Precio frente a su media corta',
      max: 10,
      points: aboveShort ? 10 : -10,
      detail: aboveShort ? 'Cierra por encima de la media de 20.' : 'Cierra por debajo de la media de 20.',
    });

    // 4. MACD: dirección y aceleración del impulso
    const histUp = v.macdHist > v.macdHistPrev;
    let macdPts;
    let macdText;
    if (v.macdHist > 0) {
      macdPts = histUp ? 20 : 8;
      macdText = histUp ? 'Impulso alcista y creciendo.' : 'Impulso alcista, pero se está frenando.';
    } else {
      macdPts = histUp ? -8 : -20;
      macdText = histUp ? 'Impulso bajista, pero se está frenando.' : 'Impulso bajista y creciendo.';
    }
    factors.push({ id: 'macd', label: 'Impulso (MACD)', max: 20, points: macdPts, detail: macdText });

    // 5. RSI
    const rsiPts = Math.round(15 * rsiShape(v.rsi));
    const r = v.rsi.toFixed(0);
    let rsiText;
    if (v.rsi <= 40) rsiText = `RSI ${r}: el precio viene perdiendo fuerza.`;
    else if (v.rsi < 60) rsiText = `RSI ${r}: zona neutra.`;
    else if (v.rsi <= 68) rsiText = `RSI ${r}: impulso comprador saludable.`;
    else if (v.rsi < cfg.rsiOverbought) rsiText = `RSI ${r}: empieza a estar sobrecomprado.`;
    else rsiText = `RSI ${r}: sobrecompra, riesgo de entrar tarde.`;
    factors.push({ id: 'rsi', label: 'Fuerza relativa (RSI)', max: 15, points: rsiPts, detail: rsiText });

    // 6. Volumen: confirma la dirección de la vela
    const relVol = v.volSma > 0 ? c.volume / v.volSma : 1;
    const dir = c.close >= c.open ? 1 : -1;
    const volPts = Math.round(dir * 10 * clamp(relVol - 0.5, 0, 1));
    factors.push({
      id: 'volume',
      label: 'Volumen',
      max: 10,
      points: volPts,
      detail:
        volPts === 0
          ? `Volumen bajo (${relVol.toFixed(1)}× lo normal): poca convicción.`
          : `Vela ${dir > 0 ? 'alcista' : 'bajista'} con ${relVol.toFixed(1)}× el volumen normal.`,
    });

    const raw = factors.reduce((s, f) => s + f.points, 0);

    // El ADX no suma ni resta: solo advierte cuando no hay tendencia clara.
    const trending = v.adx >= cfg.adxMin;
    factors.push({
      id: 'adx',
      label: 'Fuerza de la tendencia (ADX)',
      max: 0,
      points: 0,
      warn: !trending,
      detail: trending
        ? `ADX ${v.adx.toFixed(0)}: hay una tendencia definida.`
        : `ADX ${v.adx.toFixed(0)}: mercado lateral, las señales son menos fiables y la puntuación se reduce.`,
    });
    const score = Math.round(clamp(trending ? raw : raw * cfg.sidewaysFactor, -100, 100));
    factors.forEach((f) => {
      f.state = f.warn ? 'warn' : stateOf(f.points);
    });

    const f = filtersAt(ind, candles, i, cfg);
    const blockers = f.blockers;
    const extension = f.extension;
    const signal = decide(score, blockers, cfg);
    const summary = summarize(signal, score, blockers, cfg);

    const plan = makePlan(close, v.atr, cfg);

    return {
      index: i,
      time: c.time,
      price: close,
      score,
      raw,
      signal,
      trending,
      factors,
      blockers,
      summary,
      plan,
      values: { ...v, relVolume: relVol, extension },
    };
  }

  /** Niveles de una operación: stop y objetivo a una distancia fija en ATR del precio de entrada. */
  function makePlan(entry, atr, userCfg) {
    const cfg = { ...DEFAULTS, ...userCfg };
    const stopDist = cfg.atrStop * atr;
    const targetDist = cfg.atrTarget * atr;
    return {
      entry,
      stop: entry - stopDist,
      target: entry + targetDist,
      atr,
      rr: cfg.atrTarget / cfg.atrStop,
      stopPct: (stopDist / entry) * 100,
      targetPct: (targetDist / entry) * 100,
    };
  }

  function lastClosedIndex(candles) {
    for (let i = candles.length - 1; i >= 0; i--) if (isClosed(candles[i])) return i;
    return -1;
  }

  /**
   * Antigüedad: cuántas velas cerradas lleva activa la misma señal (1 = acaba de aparecer).
   * `scorer` permite medirla con otro origen de puntuación (por ejemplo, un conjunto de modelos).
   */
  function signalAge(ind, candles, i, signal, userCfg, scorer = scoreAt) {
    let age = 1;
    while (age < 200 && i - age >= 0) {
      const prev = scorer(ind, candles, i - age, userCfg);
      if (!prev || prev.signal !== signal) break;
      age++;
    }
    return age;
  }

  /** Analiza la última vela CERRADA (no se decide con una vela a medio formar). */
  function analyze(candles, userCfg) {
    const i = lastClosedIndex(candles);
    if (i < 0) return { insufficient: true };
    const ind = indicators(candles);
    const result = scoreAt(ind, candles, i, userCfg);
    if (!result) return { insufficient: true };
    result.age = signalAge(ind, candles, i, result.signal, userCfg);
    return result;
  }

  /** Tamaño de posición para arriesgar un % fijo del capital, sin apalancamiento. */
  function positionSize({ capital, riskPct, entry, stop }) {
    const perUnit = entry - stop;
    if (!(capital > 0) || !(riskPct > 0) || !(perUnit > 0) || !(entry > 0)) return null;
    const plannedRisk = (capital * riskPct) / 100;
    let qty = plannedRisk / perUnit;
    let capped = false;
    if (qty * entry > capital) {
      qty = capital / entry;
      capped = true;
    }
    return {
      qty,
      notional: qty * entry,
      pctOfCapital: ((qty * entry) / capital) * 100,
      plannedRisk,
      actualRisk: qty * perUnit,
      capped,
    };
  }

  /**
   * Simula la estrategia sobre el histórico.
   *  - Señal al cierre de la vela i -> orden a la apertura de i+1 (sin mirar al futuro).
   *  - Stop y objetivo se vigilan dentro de cada vela; si ambos caben en una
   *    misma vela se asume que salta primero el stop (lo más prudente).
   *  - Se paga comisión y deslizamiento. Riesgo fijo por operación sobre el
   *    capital actual, sin apalancamiento.
   *  - Salida por señal cuando la puntuación baja de exitScore.
   */
  function backtest(allCandles, userCfg, opts = {}) {
    const cfg = { ...DEFAULTS, ...userCfg };
    const scorer = opts.scorer || scoreAt;
    const candles = allCandles.filter(isClosed);
    const n = candles.length;
    const ind = indicators(candles);
    const fee = cfg.feePct / 100;
    const slip = cfg.slippagePct / 100;

    let start = -1;
    for (let i = 0; i < n; i++) {
      if (scorer(ind, candles, i, cfg)) {
        start = i;
        break;
      }
    }
    const empty = { trades: [], equityCurve: [], buyHoldCurve: [], stats: null, insufficient: true };
    if (start < 0 || n - start < 30) return empty;

    const trades = [];
    const equityCurve = [];
    const buyHoldCurve = [];
    let cash = 1;
    let pos = null;
    let pendingEntry = null;
    let pendingExit = false;
    let peak = 1;
    let maxDD = 0;
    let barsIn = 0;

    function openPos(price, i, atr) {
      const stop = price - cfg.atrStop * atr;
      const target = price + cfg.atrTarget * atr;
      const stopDist = price - stop;
      if (!(stopDist > 0)) return;
      let qty = (cash * cfg.riskPct) / 100 / stopDist;
      let alloc = qty * price;
      if (alloc * (1 + fee) > cash) {
        alloc = cash / (1 + fee);
        qty = alloc / price;
      }
      const entryFee = alloc * fee;
      cash -= alloc + entryFee;
      pos = { qty, alloc, entry: price, stop, target, entryFee, entryIdx: i };
    }

    function closePos(price, i, reason, isOpen) {
      const proceeds = pos.qty * price;
      const exitFee = proceeds * fee;
      cash += proceeds - exitFee;
      const pnl = proceeds - exitFee - pos.alloc - pos.entryFee;
      trades.push({
        entryTime: candles[pos.entryIdx].time,
        exitTime: candles[i].time,
        entryIdx: pos.entryIdx,
        exitIdx: i,
        entryPrice: pos.entry,
        exitPrice: price,
        stop: pos.stop,
        target: pos.target,
        pnl,
        returnPct: (pnl / pos.alloc) * 100,
        r: pnl / (pos.qty * (pos.entry - pos.stop)),
        bars: i - pos.entryIdx,
        reason,
        open: !!isOpen,
      });
      pos = null;
    }

    for (let i = start; i < n; i++) {
      const c = candles[i];

      // A. Órdenes pendientes: se ejecutan a la apertura de esta vela.
      if (pos && pendingExit) closePos(c.open * (1 - slip), i, 'señal');
      pendingExit = false;
      if (!pos && pendingEntry) openPos(c.open * (1 + slip), i, pendingEntry.atr);
      pendingEntry = null;

      // B. Stop y objetivo dentro de la vela (stop primero si caben los dos).
      if (pos) {
        if (c.low <= pos.stop) closePos(Math.min(c.open, pos.stop) * (1 - slip), i, 'stop');
        else if (c.high >= pos.target) closePos(Math.max(c.open, pos.target), i, 'objetivo');
      }

      // C. Señal con la vela ya cerrada.
      const s = scorer(ind, candles, i, cfg);
      if (pos) {
        if (s && s.score <= cfg.exitScore) pendingExit = true;
      } else if (s && s.signal === 'ENTRAR' && i < n - 1) {
        pendingEntry = { atr: ind.atr[i] };
      }

      // D. Capital marcado a mercado al cierre.
      const equity = pos ? cash + pos.qty * c.close : cash;
      peak = Math.max(peak, equity);
      maxDD = Math.max(maxDD, (peak - equity) / peak);
      if (pos) barsIn++;
      equityCurve.push({ time: c.time, value: equity });
      buyHoldCurve.push({ time: c.time, value: c.close / candles[start].close });
    }

    if (pos) {
      closePos(candles[n - 1].close, n - 1, 'abierta', true);
      equityCurve[equityCurve.length - 1].value = cash;
    }

    let bhPeak = 0;
    let bhDD = 0;
    for (const p of buyHoldCurve) {
      bhPeak = Math.max(bhPeak, p.value);
      bhDD = Math.max(bhDD, (bhPeak - p.value) / bhPeak);
    }

    const wins = trades.filter((t) => t.pnl > 0);
    const losses = trades.filter((t) => t.pnl <= 0);
    const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
    const grossLoss = -losses.reduce((s, t) => s + t.pnl, 0);
    const mean = (arr, f) => (arr.length ? arr.reduce((s, t) => s + f(t), 0) / arr.length : null);
    const stats = {
      trades: trades.length,
      wins: wins.length,
      losses: losses.length,
      winRate: trades.length ? (wins.length / trades.length) * 100 : null,
      avgWinPct: mean(wins, (t) => t.returnPct),
      avgLossPct: mean(losses, (t) => t.returnPct),
      profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : null,
      expectancyR: mean(trades, (t) => t.r),
      totalReturnPct: (cash - 1) * 100,
      buyHoldPct: (candles[n - 1].close / candles[start].close - 1) * 100,
      maxDrawdownPct: maxDD * 100,
      buyHoldDrawdownPct: bhDD * 100,
      exposurePct: (barsIn / (n - start)) * 100,
      bars: n - start,
      from: candles[start].time,
      to: candles[n - 1].time,
    };
    return { trades, equityCurve, buyHoldCurve, stats, insufficient: false };
  }

  /**
   * Decide qué aviso toca al llegar una nueva vela cerrada.
   *  - 'entry': se cumplen las condiciones de entrada.
   *  - 'exit' : una posición virtual pierde fuerza (puntuación <= exitScore).
   *  - 'avoid': el mercado pasa a EVITAR sin que hubiera posición virtual.
   * `prev` es el estado anterior ({inPos, signal, time}) o null en la primera lectura,
   * que solo fija la referencia y no avisa.
   */
  function transition(prev, analysis, userCfg) {
    const cfg = { ...DEFAULTS, ...userCfg };
    const next = { inPos: prev ? prev.inPos : analysis.signal === 'ENTRAR', signal: analysis.signal, time: analysis.time };
    if (!prev || prev.time === analysis.time) {
      if (prev) next.inPos = prev.inPos;
      return { state: next, event: null };
    }
    let event = null;
    if (!prev.inPos && analysis.signal === 'ENTRAR') {
      next.inPos = true;
      event = 'entry';
    } else if (prev.inPos && analysis.score <= cfg.exitScore) {
      next.inPos = false;
      event = 'exit';
    } else if (!prev.inPos && analysis.signal === 'EVITAR' && prev.signal !== 'EVITAR') {
      event = 'avoid';
    }
    return { state: next, event };
  }

  return {
    DEFAULTS,
    indicators,
    scoreAt,
    filtersAt,
    decide,
    summarize,
    signalAge,
    analyze,
    backtest,
    positionSize,
    makePlan,
    transition,
    lastClosedIndex,
    rsiShape,
  };
});
