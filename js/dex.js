/*
 * Memecoins de Solana que no cotizan en Binance (las que operan traders como Orangie en pump.fun o Raydium).
 *
 *   Precio, liquidez, volumen y búsqueda: API pública de DexScreener (sin clave).
 *   Velas: API pública de GeckoTerminal (sin clave, unas 30 llamadas por minuto).
 *
 * Una moneda se identifica por su contrato (la "mint" de Solana), nunca por el nombre: hay cientos de copias
 * con el mismo símbolo. En la web cada una se guarda como "dex:<contrato>".
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Dex = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CHAIN = 'solana';
  const DEXSCREENER = 'https://api.dexscreener.com';
  const GECKOTERMINAL = 'https://api.geckoterminal.com/api/v2';
  const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const PREFIX = 'dex:';
  const BATCH = 30; // direcciones por consulta de DexScreener

  // Memecoins de Solana conocidas que NO están en Binance al contado. Lista orientativa, no una recomendación:
  // la web comprueba que el símbolo devuelto coincide y enlaza a DexScreener para verificar el contrato.
  const DEFAULT_TOKENS = Object.freeze([
    { mint: '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump', symbol: 'FARTCOIN' },
    { mint: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr', symbol: 'POPCAT' },
    { mint: 'MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5', symbol: 'MEW' },
    { mint: 'CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump', symbol: 'GOAT' },
    { mint: 'ED5nyyWEzpPPiWimP8vYm7sD7TD3LAt3Q3gRTWHzPJBY', symbol: 'MOODENG' },
    { mint: 'Df6yfrKC8kZE3KNkrHERKzAetSxbrWeniQfyJY4Jpump', symbol: 'CHILLGUY' },
  ]);

  // Temporalidades de la web -> GeckoTerminal (timeframe, aggregate)
  const GT_TF = { '15m': ['minute', 15], '1h': ['hour', 1], '4h': ['hour', 4], '1d': ['day', 1] };
  const TF_SEC = { '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };

  const keyOf = (mint) => PREFIX + mint;
  const isKey = (k) => typeof k === 'string' && k.startsWith(PREFIX) && MINT_RE.test(k.slice(PREFIX.length));
  const mintOf = (k) => (isKey(k) ? k.slice(PREFIX.length) : null);
  const num = (v) => {
    const n = typeof v === 'string' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
  };

  async function getJson(url, { fetchImpl, timeoutMs = 8000 } = {}) {
    const f = fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    if (!f) throw new Error('No hay fetch disponible');
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await f(url, { signal: ctrl ? ctrl.signal : undefined, headers: { Accept: 'application/json' } });
      if (res.status === 429) throw Object.assign(new Error('Demasiadas consultas seguidas; se reintentará en un momento'), { code: 'rate-limit' });
      if (!res.ok) throw Object.assign(new Error(`El servicio respondió ${res.status}`), { code: 'http', status: res.status });
      return await res.json();
    } catch (e) {
      if (e && e.name === 'AbortError') throw Object.assign(new Error('El servicio no respondió a tiempo'), { code: 'timeout' });
      if (e && e.code) throw e;
      throw Object.assign(new Error('No hay conexión con el servicio de datos'), { code: 'network' });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Convierte un par de DexScreener en lo que usa la web. Devuelve null si le falta lo esencial. */
  function normalizePair(p) {
    if (!p || typeof p !== 'object' || p.chainId !== CHAIN) return null;
    const base = p.baseToken || {};
    const price = num(p.priceUsd);
    if (!MINT_RE.test(base.address || '') || !(price > 0) || typeof p.pairAddress !== 'string' || !MINT_RE.test(p.pairAddress)) return null;
    const liq = p.liquidity && num(p.liquidity.usd);
    return {
      mint: base.address,
      symbol: String(base.symbol || '?').slice(0, 20),
      name: String(base.name || base.symbol || '').slice(0, 40),
      quoteSymbol: String((p.quoteToken && p.quoteToken.symbol) || '').slice(0, 12),
      dex: String(p.dexId || '').slice(0, 20),
      pairAddress: p.pairAddress,
      url: typeof p.url === 'string' && /^https:\/\/dexscreener\.com\//.test(p.url) ? p.url : `https://dexscreener.com/solana/${p.pairAddress}`,
      priceUsd: price,
      liquidityUsd: liq !== null && liq >= 0 ? liq : null,
      volume24: (p.volume && num(p.volume.h24)) ?? null,
      change24: (p.priceChange && num(p.priceChange.h24)) ?? null,
      marketCap: num(p.marketCap) ?? num(p.fdv),
      createdAt: num(p.pairCreatedAt),
    };
  }

  /** De todos los pares, el de más liquidez para cada moneda (si `mints` se indica, solo esas). */
  function bestByMint(pairs, mints) {
    const want = mints ? new Set(mints) : null;
    const out = {};
    for (const raw of Array.isArray(pairs) ? pairs : []) {
      const p = normalizePair(raw);
      if (!p || (want && !want.has(p.mint))) continue;
      const cur = out[p.mint];
      if (!cur || (p.liquidityUsd || 0) > (cur.liquidityUsd || 0)) out[p.mint] = p;
    }
    return out;
  }

  /** Precio, liquidez y par principal de varias monedas. Devuelve { contrato: par }. */
  async function fetchTokens(mints, opts = {}) {
    const list = [...new Set(mints)].filter((m) => MINT_RE.test(m));
    const out = {};
    for (let i = 0; i < list.length; i += BATCH) {
      const chunk = list.slice(i, i + BATCH);
      const data = await getJson(`${DEXSCREENER}/tokens/v1/${CHAIN}/${chunk.join(',')}`, opts);
      // Este endpoint devuelve una lista de pares; se acepta también { pairs: [...] } por prudencia.
      Object.assign(out, bestByMint(Array.isArray(data) ? data : data && data.pairs, chunk));
    }
    return out;
  }

  /** Busca monedas de Solana por nombre, símbolo o contrato. Una entrada por moneda, de más a menos liquidez. */
  async function search(query, opts = {}) {
    const q = String(query || '').trim().slice(0, 80);
    if (q.length < 2) return [];
    const data = await getJson(`${DEXSCREENER}/latest/dex/search?q=${encodeURIComponent(q)}`, opts);
    const best = bestByMint(data && data.pairs);
    return Object.values(best)
      .sort((a, b) => (b.liquidityUsd || 0) - (a.liquidityUsd || 0))
      .slice(0, opts.max || 15);
  }

  /** Velas de un par (pool) de Solana, de la más antigua a la más reciente, en dólares. */
  async function fetchCandles(pool, interval, limit = 1000, opts = {}) {
    if (!MINT_RE.test(pool || '')) throw Object.assign(new Error('Par no válido'), { code: 'bad-pool' });
    const tf = GT_TF[interval];
    if (!tf) throw new Error('Temporalidad no válida');
    const n = Math.max(1, Math.min(1000, Math.floor(limit)));
    const url = `${GECKOTERMINAL}/networks/${CHAIN}/pools/${pool}/ohlcv/${tf[0]}?aggregate=${tf[1]}&limit=${n}&currency=usd`;
    const data = await getJson(url, opts);
    const list = data && data.data && data.data.attributes && data.data.attributes.ohlcv_list;
    if (!Array.isArray(list)) throw Object.assign(new Error('Respuesta inesperada del servicio de velas'), { code: 'format' });
    const nowSec = Math.floor((opts.now ? opts.now() : Date.now()) / 1000);
    const sec = TF_SEC[interval];
    const byTime = new Map();
    for (const r of list) {
      if (!Array.isArray(r) || r.length < 5) continue;
      const [time, open, high, low, close, volume] = r.map(num);
      if (!(time > 0) || !(open > 0) || !(high > 0) || !(low > 0) || !(close > 0)) continue;
      byTime.set(time, { time, open, high: Math.max(high, open, close), low: Math.min(low, open, close), close, volume: volume || 0, closed: time + sec <= nowSec });
    }
    return [...byTime.values()].sort((a, b) => a.time - b.time);
  }

  return { CHAIN, MINT_RE, DEFAULT_TOKENS, GT_TF, keyOf, isKey, mintOf, normalizePair, bestByMint, fetchTokens, search, fetchCandles };
});
