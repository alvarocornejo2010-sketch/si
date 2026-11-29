/*
 * Copytrading: lee las compras y ventas de billeteras de Solana directamente de la cadena.
 *
 * Usa el RPC público de Solana (o el que se configure): getSignaturesForAddress para ver las transacciones
 * nuevas de una billetera y getTransaction para saber qué cambió en sus saldos. Una transacción cuenta como:
 *   - COMPRA si la billetera recibe una moneda y paga SOL, USDC o USDT;
 *   - VENTA si entrega una moneda y recibe SOL, USDC o USDT.
 * Funciona igual para pump.fun, Raydium, Jupiter, etc., porque solo mira los saldos antes y después.
 * Las transferencias, los intercambios entre dos memecoins y las transacciones fallidas se ignoran.
 *
 * Funciones puras más un pequeño cliente JSON-RPC con fetch inyectable (se prueba sin red).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Copy = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULT_RPC = 'https://api.mainnet-beta.solana.com';
  const ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
  const WSOL = 'So11111111111111111111111111111111111111112';
  const STABLES = {
    EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
    Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
  };
  const MIN_USD = 1; // por debajo, polvo o pruebas
  const EPS = 1e-12;

  // Billeteras de ejemplo. NO están verificadas por la app: compruébalas en kolscan.io o solscan.io.
  const SUGGESTED_WALLETS = Object.freeze([
    { address: '96sErVjEN7LNJ6Uvj63bdRWZxNuBngj56fnT9biHLKBf', name: 'Orangie (sin verificar)' },
  ]);

  let rpcId = 0;
  async function rpc(url, method, params, { fetchImpl, timeoutMs = 10000 } = {}) {
    const f = fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    if (!f) throw new Error('No hay fetch disponible');
    if (!/^https:\/\//i.test(url || '')) throw Object.assign(new Error('La dirección RPC debe empezar por https://'), { code: 'bad-rpc' });
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await f(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (res.status === 429) throw Object.assign(new Error('El RPC de Solana pide ir más despacio (límite de consultas)'), { code: 'rate-limit' });
      if (res.status === 403) throw Object.assign(new Error('El RPC de Solana rechaza las consultas desde aquí; configura otro RPC'), { code: 'forbidden' });
      if (!res.ok) throw Object.assign(new Error(`El RPC de Solana respondió ${res.status}`), { code: 'http', status: res.status });
      const body = await res.json();
      if (body && body.error) throw Object.assign(new Error(`RPC: ${body.error.message || 'error'}`), { code: 'rpc' });
      return body ? body.result : null;
    } catch (e) {
      if (e && e.name === 'AbortError') throw Object.assign(new Error('El RPC de Solana no respondió a tiempo'), { code: 'timeout' });
      if (e && e.code) throw e;
      throw Object.assign(new Error('No hay conexión con el RPC de Solana'), { code: 'network' });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const keyStr = (k) => (typeof k === 'string' ? k : k && typeof k.pubkey === 'string' ? k.pubkey : null);
  const uiAmount = (b) => {
    const u = b && b.uiTokenAmount;
    if (!u) return 0;
    if (typeof u.uiAmountString === 'string') return Number(u.uiAmountString) || 0;
    if (typeof u.uiAmount === 'number') return u.uiAmount;
    if (typeof u.amount === 'string' && Number.isFinite(u.decimals)) return Number(u.amount) / 10 ** u.decimals;
    return 0;
  };

  /**
   * Interpreta una transacción (getTransaction con encoding "jsonParsed") desde el punto de vista de `wallet`.
   * Devuelve la operación o null si no es una compra/venta clara. `solUsd` convierte SOL a dólares.
   */
  function parseSwap(tx, wallet, solUsd) {
    if (!tx || !tx.meta || tx.meta.err) return null;
    const msg = tx.transaction && tx.transaction.message;
    const keys = (msg && Array.isArray(msg.accountKeys) ? msg.accountKeys : []).map(keyStr);
    const idx = keys.indexOf(wallet);
    if (idx < 0) return null;
    const pre = tx.meta.preBalances || [];
    const post = tx.meta.postBalances || [];
    let sol = ((post[idx] || 0) - (pre[idx] || 0)) / 1e9;
    if (idx === 0 && Number.isFinite(tx.meta.fee)) sol += tx.meta.fee / 1e9; // la comisión de red no es parte del precio

    const deltas = {};
    const before = {};
    for (const b of tx.meta.preTokenBalances || []) {
      if (b.owner !== wallet) continue;
      deltas[b.mint] = (deltas[b.mint] || 0) - uiAmount(b);
      before[b.mint] = (before[b.mint] || 0) + uiAmount(b);
    }
    for (const b of tx.meta.postTokenBalances || []) {
      if (b.owner !== wallet) continue;
      deltas[b.mint] = (deltas[b.mint] || 0) + uiAmount(b);
    }
    if (deltas[WSOL]) {
      sol += deltas[WSOL];
      delete deltas[WSOL];
    }
    let quote = 'SOL';
    let quoteDelta = sol;
    for (const [mint, name] of Object.entries(STABLES)) {
      if (Math.abs(deltas[mint] || 0) > EPS) {
        quote = name;
        quoteDelta = deltas[mint];
      }
      delete deltas[mint];
    }
    const moved = Object.entries(deltas).filter(([, d]) => Math.abs(d) > EPS);
    if (moved.length !== 1) return null;
    const [mint, tokenDelta] = moved[0];
    const side = tokenDelta > 0 && quoteDelta < 0 ? 'buy' : tokenDelta < 0 && quoteDelta > 0 ? 'sell' : null;
    if (!side) return null;
    const quoteAmount = Math.abs(quoteDelta);
    const usd = quote === 'SOL' ? (solUsd > 0 ? quoteAmount * solUsd : null) : quoteAmount;
    if (usd !== null && usd < MIN_USD) return null;
    const tokenAmount = Math.abs(tokenDelta);
    const preAmount = before[mint] || 0;
    return {
      signature: tx.transaction.signatures && tx.transaction.signatures[0],
      time: Number.isFinite(tx.blockTime) ? tx.blockTime * 1000 : null,
      wallet,
      side,
      mint,
      tokenAmount,
      quote,
      quoteAmount,
      usd,
      priceUsd: usd !== null ? usd / tokenAmount : null,
      soldFraction: side === 'sell' ? (preAmount > 0 ? Math.min(1, tokenAmount / preAmount) : 1) : null,
    };
  }

  /**
   * Novedades de una billetera desde `lastSig`. La primera vez (sin `lastSig`) solo fija el punto de partida:
   * no se avisa de operaciones antiguas. Devuelve { events (de la más antigua a la más nueva), lastSig, skipped }.
   */
  async function poll({ rpcUrl = DEFAULT_RPC, wallet, lastSig, solUsd, maxTx = 10, fetchImpl, timeoutMs }) {
    if (!ADDR_RE.test(wallet || '')) throw Object.assign(new Error('Dirección de billetera no válida'), { code: 'bad-wallet' });
    const opts = { fetchImpl, timeoutMs };
    const cfg = { limit: lastSig ? 25 : 1 };
    if (lastSig) cfg.until = lastSig;
    const sigs = (await rpc(rpcUrl, 'getSignaturesForAddress', [wallet, cfg], opts)) || [];
    if (!sigs.length) return { events: [], lastSig: lastSig || null, skipped: 0 };
    const newest = sigs[0].signature;
    if (!lastSig) return { events: [], lastSig: newest, skipped: 0 };
    const ok = sigs.filter((s) => !s.err && SIG_RE.test(s.signature || ''));
    const take = ok.slice(0, maxTx); // las más recientes
    const events = [];
    for (const s of take.reverse()) {
      const tx = await rpc(rpcUrl, 'getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }], opts);
      const ev = parseSwap(tx, wallet, solUsd);
      if (ev) events.push({ ...ev, signature: ev.signature || s.signature, time: ev.time || (s.blockTime ? s.blockTime * 1000 : null) });
    }
    return { events, lastSig: newest, skipped: ok.length - take.length };
  }

  /** Estadísticas de lo que habría pasado copiando a cada trader (a partir de las operaciones de la cartera). */
  function statsByWallet(trades) {
    const out = {};
    for (const t of trades || []) {
      if (!t.copy || !t.copy.wallet) continue;
      const s = (out[t.copy.wallet] ||= { open: 0, closed: 0, wins: 0, pnl: 0, invested: 0 });
      if (t.status === 'open') s.open++;
      else {
        s.closed++;
        s.pnl += t.pnl;
        s.invested += t.amount;
        if (t.pnl > 0) s.wins++;
      }
    }
    for (const s of Object.values(out)) s.winRate = s.closed ? (s.wins / s.closed) * 100 : null;
    return out;
  }

  return { DEFAULT_RPC, ADDR_RE, WSOL, STABLES, SUGGESTED_WALLETS, rpc, parseSwap, poll, statsByWallet };
});
