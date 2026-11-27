/*
 * Mi cuenta: posiciones abiertas, exposición y tamaño de las nuevas operaciones.
 *
 * Funciones puras, sin acceso al navegador ni a la red, para poder comprobarlas con pruebas.
 * Solo operaciones al contado (compra, sin apalancamiento): el stop siempre está por debajo de la entrada.
 *
 * Los datos los introduce la persona a mano y se guardan en su navegador (más adelante, el panel se podrá
 * alimentar desde el exchange en solo lectura). Nada de esto sale del navegador.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Account = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_POSITIONS = 50;
  const NEAR_STOP = 0.25; // "cerca del stop": queda un 25 % o menos del recorrido entre la entrada y el stop
  const NEAR_TARGET = 0.8; // "cerca del objetivo": se ha recorrido el 80 % o más del camino
  const SYMBOL_RE = /^[A-Z0-9]{5,20}$/;
  const DEFAULTS = Object.freeze({ maxOpenRiskPct: 5, feePct: 0.1 });

  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  const posNum = (v) => {
    const n = typeof v === 'string' ? Number(v.replace(',', '.')) : v;
    return finite(n) && n > 0 ? n : null;
  };

  /** Valida una posición escrita a mano. Devuelve { ok, position } o { ok:false, error }. */
  function parsePosition(raw, { id } = {}) {
    const r = raw || {};
    const symbol = String(r.symbol || '').toUpperCase();
    if (!SYMBOL_RE.test(symbol)) return { ok: false, error: 'Elige un par.' };
    const qty = posNum(r.qty);
    const entry = posNum(r.entry);
    const stop = posNum(r.stop);
    if (qty === null) return { ok: false, error: 'La cantidad debe ser un número mayor que cero.' };
    if (entry === null) return { ok: false, error: 'El precio de entrada debe ser un número mayor que cero.' };
    if (stop === null) return { ok: false, error: 'El stop es obligatorio: sin él no se puede medir cuánto arriesgas.' };
    if (stop >= entry) return { ok: false, error: 'El stop debe estar por debajo de la entrada (operaciones de compra al contado).' };
    let target = null;
    if (r.target !== undefined && r.target !== null && r.target !== '') {
      target = posNum(r.target);
      if (target === null || target <= entry) return { ok: false, error: 'El objetivo debe ser un número mayor que la entrada, o dejarse vacío.' };
    }
    const openedAt = finite(r.openedAt) && r.openedAt > 0 ? r.openedAt : null;
    const note = String(r.note || '').slice(0, 80);
    return { ok: true, position: { id: String(id || r.id || ''), symbol, qty, entry, stop, target, openedAt, note } };
  }

  /** Limpia lo que haya guardado o importado: descarta lo inválido y limita el número de posiciones. */
  function sanitize(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const seen = new Set();
    const positions = [];
    for (const p of Array.isArray(src.positions) ? src.positions : []) {
      const id = p && typeof p.id === 'string' && /^[a-z0-9]{4,24}$/.test(p.id) ? p.id : null;
      const r = parsePosition(p, { id });
      if (!r.ok || !id || seen.has(id)) continue;
      seen.add(id);
      positions.push(r.position);
      if (positions.length >= MAX_POSITIONS) break;
    }
    const num = (v, lo, hi, d) => (finite(v) && v >= lo && v <= hi ? v : d);
    return { positions, maxOpenRiskPct: num(src.maxOpenRiskPct, 0.5, 100, DEFAULTS.maxOpenRiskPct), feePct: num(src.feePct, 0, 2, DEFAULTS.feePct) };
  }

  /** Estado de una posición con el precio actual. `price` puede ser null (sin dato). */
  function evaluate(pos, price) {
    const cost = pos.qty * pos.entry;
    const riskAtEntry = pos.qty * (pos.entry - pos.stop);
    const out = { id: pos.id, symbol: pos.symbol, cost, riskAtEntry, price: finite(price) ? price : null };
    if (out.price === null) return { ...out, status: 'unknown', value: null, pnl: null, pnlPct: null, rNow: null, toStopPct: null, toTargetPct: null, riskToStop: null };
    const value = pos.qty * price;
    const pnl = value - cost;
    const toStop = (price - pos.stop) / (pos.entry - pos.stop); // 1 = en la entrada, 0 = en el stop
    const toTarget = pos.target ? (price - pos.entry) / (pos.target - pos.entry) : null; // 0 = en la entrada, 1 = en el objetivo
    let status = 'ok';
    if (price <= pos.stop) status = 'stop';
    else if (pos.target && price >= pos.target) status = 'target';
    else if (toStop <= NEAR_STOP) status = 'near-stop';
    else if (toTarget !== null && toTarget >= NEAR_TARGET) status = 'near-target';
    return {
      ...out,
      status,
      value,
      pnl,
      pnlPct: (pnl / cost) * 100,
      rNow: riskAtEntry > 0 ? pnl / riskAtEntry : null, // ganancia o pérdida medida en "riesgos iniciales"
      toStopPct: (price / pos.stop - 1) * 100, // cuánto puede bajar aún el precio hasta el stop
      toTargetPct: pos.target ? (pos.target / price - 1) * 100 : null,
      riskToStop: Math.max(0, pos.qty * (price - pos.stop)), // lo que perderías desde ahora si salta el stop
    };
  }

  /**
   * Resumen de la cuenta. `capital` es el dinero total de la cuenta (en la moneda de cotización, normalmente USDT)
   * medido al precio de compra: lo que está en posiciones más lo que queda libre.
   */
  function summarize(account, capital, prices) {
    const acc = sanitize(account);
    const positions = acc.positions.map((p) => evaluate(p, prices ? prices[p.symbol] : null));
    const known = positions.filter((p) => p.status !== 'unknown');
    const invested = positions.reduce((s, p) => s + p.cost, 0);
    const pnl = known.reduce((s, p) => s + p.pnl, 0);
    const openRisk = positions.reduce((s, p) => s + (p.riskToStop === null ? p.riskAtEntry : p.riskToStop), 0);
    const byPair = {};
    for (const p of positions) byPair[p.symbol] = (byPair[p.symbol] || 0) + p.cost;
    const pairs = Object.entries(byPair)
      .map(([symbol, cost]) => ({ symbol, cost, pctOfCapital: capital > 0 ? (cost / capital) * 100 : null }))
      .sort((a, b) => b.cost - a.cost);

    const out = {
      positions,
      invested,
      free: capital - invested,
      pnl,
      pnlPct: capital > 0 ? (pnl / capital) * 100 : null,
      equity: capital + pnl,
      investedPct: capital > 0 ? (invested / capital) * 100 : null,
      openRisk,
      openRiskPct: capital > 0 ? (openRisk / capital) * 100 : null,
      maxOpenRiskPct: acc.maxOpenRiskPct,
      pairs,
      unknownPrices: positions.length - known.length,
      warnings: [],
    };

    const w = out.warnings;
    if (capital > 0 && invested > capital * 1.0001) {
      w.push({ level: 'bad', code: 'over-capital', text: 'Tus posiciones suman más que el capital indicado. Revisa el capital o las cantidades: los cálculos de tamaño dejan de ser fiables.' });
    }
    if (out.openRiskPct !== null && out.openRiskPct > acc.maxOpenRiskPct) {
      w.push({ level: 'warn', code: 'risk-limit', text: `Si saltaran todos los stops perderías el ${fmt1(out.openRiskPct)} % del capital, por encima del límite que fijaste (${fmt1(acc.maxOpenRiskPct)} %).` });
    }
    if (pairs.length && capital > 0 && pairs[0].pctOfCapital > 40) {
      w.push({ level: 'warn', code: 'concentration', text: `El ${fmt0(pairs[0].pctOfCapital)} % de tu capital está en un solo par (${pairs[0].symbol}).` });
    }
    if (pairs.length >= 2) {
      w.push({ level: 'info', code: 'correlation', text: 'Las criptomonedas suelen moverse a la vez: varias posiciones abiertas pueden comportarse casi como una sola y perder juntas.' });
    }
    if (out.unknownPrices) {
      w.push({ level: 'warn', code: 'no-price', text: `${out.unknownPrices} posición(es) sin precio en vivo: su ganancia y su cercanía al stop no se pueden calcular ahora.` });
    }
    return out;
  }

  function fmt1(v) {
    return (Math.round(v * 10) / 10).toString().replace('.', ',');
  }
  function fmt0(v) {
    return String(Math.round(v));
  }

  /**
   * Tamaño de una operación nueva teniendo en cuenta la cuenta real: el riesgo fijo por operación, el dinero libre,
   * el riesgo que ya hay abierto y las comisiones de ida y vuelta.
   */
  function sizeNew({ capital, riskPct, entry, stop, free, openRisk = 0, maxOpenRiskPct = DEFAULTS.maxOpenRiskPct, feePct = DEFAULTS.feePct }) {
    const perUnit = entry - stop;
    if (!(capital > 0) || !(riskPct > 0) || !(entry > 0) || !(perUnit > 0)) return null;
    const plannedRisk = (capital * riskPct) / 100;
    let qty = plannedRisk / perUnit;
    let limitedBy = null;

    const cashLeft = Math.max(0, finite(free) ? free : capital);
    const qtyCash = cashLeft / (entry * (1 + feePct / 100));
    if (qty > qtyCash) {
      qty = qtyCash;
      limitedBy = 'cash';
    }
    const riskRoom = Math.max(0, (capital * maxOpenRiskPct) / 100 - openRisk);
    const qtyRisk = riskRoom / perUnit;
    if (qty > qtyRisk) {
      qty = qtyRisk;
      limitedBy = riskRoom <= 0 ? 'no-room' : 'risk-limit';
    }

    const notional = qty * entry;
    const actualRisk = qty * perUnit;
    const feeCost = notional * (feePct / 100) * 2; // compra y venta
    return {
      qty,
      notional,
      pctOfCapital: (notional / capital) * 100,
      plannedRisk,
      actualRisk,
      limitedBy,
      feeCost,
      feeInR: actualRisk > 0 ? feeCost / actualRisk : null, // cuánto del riesgo se lo comen las comisiones
      openRiskAfterPct: ((openRisk + actualRisk) / capital) * 100,
    };
  }

  /** Avisos nuevos al cambiar el estado de las posiciones. `prev` es { id: estado } de la comprobación anterior. */
  function statusChanges(prev, evaluated) {
    const RANK = { unknown: -1, ok: 0, 'near-target': 1, 'near-stop': 1, target: 2, stop: 2 };
    const events = [];
    for (const p of evaluated) {
      const before = prev ? prev[p.id] : undefined;
      if (before === undefined || before === p.status) continue; // primera vez que se ve o sin cambios: no se avisa
      if (p.status === 'ok' || p.status === 'unknown') continue;
      if (RANK[p.status] > RANK[before] || (RANK[p.status] === RANK[before] && p.status !== before)) events.push({ id: p.id, symbol: p.symbol, status: p.status, from: before });
    }
    return events;
  }

  /**
   * Pares con posición abierta cuya situación ha empeorado hasta 'ESPERAR' (la puntuación cayó al umbral de salida)
   * o 'EVITAR' desde la comprobación anterior. `prev` y `current` son { símbolo: 'A_FAVOR'|'ESPERAR'|'EVITAR' };
   * quien llama decide qué puntuación cuenta como 'A_FAVOR', para no avisar por oscilaciones pequeñas.
   */
  function signalChanges(prev, current, heldSymbols) {
    const out = [];
    for (const symbol of new Set(heldSymbols)) {
      const before = prev && prev[symbol];
      const now = current && current[symbol];
      if (before && now && before !== now && (now === 'ESPERAR' || now === 'EVITAR')) out.push({ symbol, from: before, to: now });
    }
    return out;
  }

  return { MAX_POSITIONS, NEAR_STOP, NEAR_TARGET, DEFAULTS, parsePosition, sanitize, evaluate, summarize, sizeNew, statusChanges, signalChanges };
});
