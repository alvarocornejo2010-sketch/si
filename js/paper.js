/*
 * Operaciones con dinero ficticio ("paper trading").
 *
 * Simula lo que pasaría de verdad, con los costes que uno suele olvidar:
 *   - Binance: comisión del 0,1 % al comprar y al vender, y un pequeño deslizamiento.
 *   - Memecoins en un DEX: comisión del 1 % por lado (pool + bot de trading, como Photon o Axiom) y el
 *     impacto en el precio según la liquidez del par: en una pool con poca liquidez, comprar mucho sube
 *     el precio que pagas y vender lo baja. Se calcula como en una pool de producto constante (x·y = k).
 *   - Stop y objetivo: se comprueban con las velas (máximos y mínimos), también los que ocurrieron con la
 *     web cerrada. Si en una misma vela caben los dos, se asume que saltó primero el stop. Si el precio abre
 *     ya por debajo del stop (un hueco), se vende a ese precio, peor que el stop.
 *
 * Funciones puras: no tocan la red ni el navegador.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Paper = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VERSION = 1;
  const DEFAULT_BALANCE = 10000;
  const MAX_TRADES = 500;
  const COSTS = Object.freeze({
    binance: Object.freeze({ feePct: 0.1, slipPct: 0.05 }),
    dex: Object.freeze({ feePct: 1, minSlipPct: 0.1, unknownLiqSlipPct: 2 }),
  });

  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  const pos = (v) => finite(v) && v > 0;

  function create(startBalance = DEFAULT_BALANCE, now = Date.now()) {
    const b = pos(startBalance) ? Math.min(startBalance, 1e9) : DEFAULT_BALANCE;
    return { version: VERSION, startBalance: b, cash: b, trades: [], createdAt: now };
  }

  /** Deslizamiento al comprar `amount` dólares (en tanto por uno). */
  function buySlip(kind, amount, liquidityUsd) {
    if (kind !== 'dex') return COSTS.binance.slipPct / 100;
    if (!pos(liquidityUsd)) return COSTS.dex.unknownLiqSlipPct / 100;
    const reserve = liquidityUsd / 2; // la mitad de la liquidez está del lado del dinero
    return Math.max(COSTS.dex.minSlipPct / 100, amount / reserve);
  }

  /** Compra: cuánto se paga de comisión, a qué precio medio se llena y cuántas monedas se reciben. */
  function buyFill({ kind, amount, price, liquidityUsd }) {
    const c = kind === 'dex' ? COSTS.dex : COSTS.binance;
    const fee = (amount * c.feePct) / 100;
    const net = amount - fee;
    const slip = buySlip(kind, net, liquidityUsd);
    const fillPrice = price * (1 + slip);
    return { fee, net, slip, fillPrice, qty: net / fillPrice };
  }

  /** Venta de `qty` monedas al precio de mercado `price`: lo que realmente llega a la cuenta. */
  function sellFill({ kind, qty, price, liquidityUsd }) {
    const c = kind === 'dex' ? COSTS.dex : COSTS.binance;
    const gross = qty * price;
    let proceeds;
    if (kind !== 'dex') proceeds = gross * (1 - COSTS.binance.slipPct / 100);
    else if (!pos(liquidityUsd)) proceeds = gross * (1 - COSTS.dex.unknownLiqSlipPct / 100);
    else {
      const reserve = liquidityUsd / 2;
      proceeds = Math.min(gross / (1 + gross / reserve), gross * (1 - COSTS.dex.minSlipPct / 100));
    }
    const fee = (proceeds * c.feePct) / 100;
    return { gross, proceeds, fee, net: proceeds - fee, slipCost: gross - proceeds };
  }

  function validTrade(t) {
    return (
      t &&
      typeof t.id === 'string' &&
      /^[a-z0-9]{4,24}$/.test(t.id) &&
      typeof t.key === 'string' &&
      t.key.length <= 60 &&
      (t.kind === 'binance' || t.kind === 'dex') &&
      (t.status === 'open' || t.status === 'closed') &&
      pos(t.amount) &&
      pos(t.qty) &&
      pos(t.entryPrice) &&
      pos(t.marketEntry) &&
      finite(t.openedAt) &&
      (t.stop === null || pos(t.stop)) &&
      (t.target === null || pos(t.target)) &&
      (t.status === 'open' || (finite(t.exitNet) && pos(t.exitPrice) && finite(t.closedAt)))
    );
  }

  /** Limpia lo guardado o importado. Si no es válido, empieza una cuenta nueva. */
  function sanitize(raw, now = Date.now()) {
    if (!raw || typeof raw !== 'object' || raw.version !== VERSION || !pos(raw.startBalance) || !finite(raw.cash)) return create(DEFAULT_BALANCE, now);
    const seen = new Set();
    const trades = [];
    for (const t of Array.isArray(raw.trades) ? raw.trades : []) {
      if (!validTrade(t) || seen.has(t.id)) continue;
      seen.add(t.id);
      trades.push({ ...t, symbol: String(t.symbol || '?').slice(0, 20), name: String(t.name || '').slice(0, 40) });
      if (trades.length >= MAX_TRADES) break;
    }
    return { version: VERSION, startBalance: raw.startBalance, cash: raw.cash, trades, createdAt: finite(raw.createdAt) ? raw.createdAt : now };
  }

  /**
   * Abre una operación. `stopPct` y `targetPct` (opcionales) se miden desde el precio de mercado al entrar.
   * Devuelve { ok, trade } o { ok:false, error }. Modifica `acc` solo si sale bien.
   */
  function open(acc, { id, key, kind, symbol, name, amount, price, liquidityUsd, stopPct, targetPct, now = Date.now() }) {
    if (!pos(amount) || amount < 1) return { ok: false, error: 'Indica cuánto dinero ficticio quieres poner (al menos 1).' };
    if (amount > acc.cash + 1e-9) return { ok: false, error: `No tienes tanto dinero disponible (te quedan ${acc.cash.toFixed(2)}).` };
    if (!pos(price)) return { ok: false, error: 'Todavía no hay precio de esta moneda. Espera a que cargue.' };
    if (acc.trades.length >= MAX_TRADES) return { ok: false, error: `Como máximo se guardan ${MAX_TRADES} operaciones. Borra el historial para seguir.` };
    if (stopPct !== null && stopPct !== undefined && !(finite(stopPct) && stopPct > 0 && stopPct < 100)) return { ok: false, error: 'El stop debe ser un porcentaje entre 0 y 100, o quedar vacío.' };
    if (targetPct !== null && targetPct !== undefined && !(finite(targetPct) && targetPct > 0 && targetPct <= 100000)) return { ok: false, error: 'El objetivo debe ser un porcentaje mayor que 0, o quedar vacío.' };
    const f = buyFill({ kind, amount, price, liquidityUsd });
    const trade = {
      id,
      key,
      kind,
      symbol: String(symbol || '?').slice(0, 20),
      name: String(name || '').slice(0, 40),
      status: 'open',
      amount,
      qty: f.qty,
      entryPrice: f.fillPrice,
      marketEntry: price,
      feeIn: f.fee,
      slipIn: f.net - f.qty * price, // lo que costó el deslizamiento al entrar
      liqAtEntry: pos(liquidityUsd) ? liquidityUsd : null,
      stop: finite(stopPct) ? price * (1 - stopPct / 100) : null,
      target: finite(targetPct) ? price * (1 + targetPct / 100) : null,
      openedAt: now,
      best: price,
      worst: price,
      lastPrice: price,
      lastLiq: pos(liquidityUsd) ? liquidityUsd : null,
    };
    acc.cash -= amount;
    acc.trades.unshift(trade);
    return { ok: true, trade };
  }

  /** Cuánto vale una operación abierta si se vendiera ahora (con comisiones y deslizamiento). */
  function valueOf(t, price = t.lastPrice, liquidityUsd = t.lastLiq) {
    if (!pos(price)) return null;
    const s = sellFill({ kind: t.kind, qty: t.qty, price, liquidityUsd });
    const pnl = s.net - t.amount;
    return { price, gross: s.gross, net: s.net, fee: s.fee, slipCost: s.slipCost, pnl, pnlPct: (pnl / t.amount) * 100, grossPnlPct: (price / t.marketEntry - 1) * 100 };
  }

  /** Cierra una operación al precio indicado. Devuelve la operación cerrada o null. */
  function close(acc, id, { price, liquidityUsd, reason = 'manual', now = Date.now() }) {
    const t = acc.trades.find((x) => x.id === id && x.status === 'open');
    if (!t || !pos(price)) return null;
    const v = valueOf(t, price, pos(liquidityUsd) ? liquidityUsd : t.lastLiq);
    Object.assign(t, {
      status: 'closed',
      exitPrice: price,
      exitNet: v.net,
      feeOut: v.fee,
      slipOut: v.slipCost,
      pnl: v.pnl,
      pnlPct: v.pnlPct,
      reason,
      closedAt: now,
      best: Math.max(t.best, price),
      worst: Math.min(t.worst, price),
      lastPrice: price,
    });
    acc.cash += v.net;
    return t;
  }

  /**
   * Vende una parte (`fraction`, de 0 a 1) de una operación abierta. La parte vendida queda en el historial como
   * una operación cerrada propia (con id `newId`); el resto sigue abierto con la cantidad y el coste reducidos.
   * Con fraction >= 0,999 se cierra entera. Devuelve la operación cerrada (la parte vendida) o null.
   */
  function reduce(acc, id, fraction, { price, liquidityUsd, reason = 'manual', now = Date.now(), newId }) {
    const t = acc.trades.find((x) => x.id === id && x.status === 'open');
    if (!t || !pos(price) || !(fraction > 0)) return null;
    if (fraction >= 0.999) return close(acc, id, { price, liquidityUsd, reason, now });
    if (typeof newId !== 'string' || !/^[a-z0-9]{4,24}$/.test(newId)) return null;
    const part = { ...t, id: newId, amount: t.amount * fraction, qty: t.qty * fraction, feeIn: (t.feeIn || 0) * fraction, slipIn: (t.slipIn || 0) * fraction, parentId: t.id };
    t.amount *= 1 - fraction;
    t.qty *= 1 - fraction;
    t.feeIn = (t.feeIn || 0) * (1 - fraction);
    t.slipIn = (t.slipIn || 0) * (1 - fraction);
    acc.trades.splice(acc.trades.indexOf(t) + 1, 0, part);
    return close(acc, newId, { price, liquidityUsd, reason, now });
  }

  /** Actualiza el último precio y los extremos alcanzados. */
  function mark(t, price, liquidityUsd) {
    if (!pos(price)) return;
    t.lastPrice = price;
    if (pos(liquidityUsd)) t.lastLiq = liquidityUsd;
    if (t.status === 'open') {
      t.best = Math.max(t.best, price);
      t.worst = Math.min(t.worst, price);
    }
  }

  /**
   * Recorre las velas posteriores a la entrada. Devuelve { best, worst, hit } donde `hit` es
   * { reason: 'stop'|'target', price, time } si saltó el stop o se alcanzó el objetivo.
   * Solo cuenta velas que empiezan en o después de la entrada: las anteriores mezclarían precios previos.
   */
  function scanCandles(t, candles) {
    let best = t.best;
    let worst = t.worst;
    for (const c of Array.isArray(candles) ? candles : []) {
      if (c.time * 1000 < t.openedAt) continue;
      if (t.stop !== null && c.open <= t.stop) return { best, worst: Math.min(worst, c.open), hit: { reason: 'stop', price: c.open, time: c.time * 1000 } };
      if (t.stop !== null && c.low <= t.stop) return { best: Math.max(best, c.open), worst: Math.min(worst, t.stop), hit: { reason: 'stop', price: t.stop, time: c.time * 1000 } };
      if (t.target !== null && c.open >= t.target) return { best: Math.max(best, c.open), worst, hit: { reason: 'target', price: c.open, time: c.time * 1000 } };
      if (t.target !== null && c.high >= t.target) return { best: Math.max(best, t.target), worst: Math.min(worst, c.low), hit: { reason: 'target', price: t.target, time: c.time * 1000 } };
      best = Math.max(best, c.high);
      worst = Math.min(worst, c.low);
    }
    return { best, worst, hit: null };
  }

  /** Comprobación con el precio en vivo: ¿toca el stop o el objetivo? */
  function liveHit(t, price) {
    if (!pos(price) || t.status !== 'open') return null;
    if (t.stop !== null && price <= t.stop) return { reason: 'stop', price };
    if (t.target !== null && price >= t.target) return { reason: 'target', price };
    return null;
  }

  /** Lo que valdría hoy una operación cerrada si no se hubiera vendido. */
  function ifHeld(t, price, liquidityUsd) {
    if (!pos(price)) return null;
    const s = sellFill({ kind: t.kind, qty: t.qty, price, liquidityUsd });
    const pnl = s.net - t.amount;
    return { pnl, pnlPct: (pnl / t.amount) * 100, vsActual: pnl - (t.pnl || 0) };
  }

  /** Resumen de la cuenta con los últimos precios conocidos de cada operación abierta. */
  function summary(acc) {
    const open = acc.trades.filter((t) => t.status === 'open');
    const closed = acc.trades.filter((t) => t.status === 'closed');
    let openNet = 0;
    let unrealized = 0;
    let openRisk = 0;
    for (const t of open) {
      const v = valueOf(t);
      if (!v) continue;
      openNet += v.net;
      unrealized += v.pnl;
      // Lo que se perdería desde ahora: hasta el stop, o todo si no hay stop (una memecoin puede irse a cero).
      openRisk += t.stop !== null ? Math.max(0, v.net - sellFill({ kind: t.kind, qty: t.qty, price: t.stop, liquidityUsd: t.lastLiq }).net) : v.net;
    }
    const realized = closed.reduce((s, t) => s + t.pnl, 0);
    const wins = closed.filter((t) => t.pnl > 0).length;
    const fees = acc.trades.reduce((s, t) => s + (t.feeIn || 0) + (t.feeOut || 0) + Math.max(0, t.slipIn || 0) + Math.max(0, t.slipOut || 0), 0);
    const equity = acc.cash + openNet;
    const sorted = closed.slice().sort((a, b) => b.pnl - a.pnl);
    return {
      cash: acc.cash,
      equity,
      startBalance: acc.startBalance,
      totalPnl: equity - acc.startBalance,
      totalPnlPct: ((equity - acc.startBalance) / acc.startBalance) * 100,
      realized,
      unrealized,
      openCount: open.length,
      openNet,
      openRisk,
      openRiskPct: equity > 0 ? (openRisk / equity) * 100 : null,
      closedCount: closed.length,
      wins,
      losses: closed.length - wins,
      winRate: closed.length ? (wins / closed.length) * 100 : null,
      costs: fees,
      bestTrade: sorted[0] || null,
      worstTrade: sorted.length ? sorted[sorted.length - 1] : null,
    };
  }

  return { VERSION, DEFAULT_BALANCE, MAX_TRADES, COSTS, create, sanitize, buyFill, sellFill, open, valueOf, close, reduce, mark, scanCandles, liveHit, ifHeld, summary };
});
