const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../js/dex.js');

const MINT_A = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump';
const MINT_B = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';
const POOL_1 = 'Bzc9NZfMqkXR6fz1DBph7BDf9BroyEf6pnzESP7v5iiw';
const POOL_2 = 'FRhB8L7Y9Qq41qZXYLtC2nw8An1RJfLLxRF2x9RwLLMo';
const POOL_3 = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';

const pair = (o = {}) => ({
  chainId: 'solana', dexId: 'raydium', url: `https://dexscreener.com/solana/${o.pairAddress || POOL_1}`, pairAddress: POOL_1,
  baseToken: { address: MINT_A, name: 'Fartcoin', symbol: 'Fartcoin' }, quoteToken: { symbol: 'SOL' },
  priceUsd: '0.7512', liquidity: { usd: 25000000 }, volume: { h24: 1.2e8 }, priceChange: { h24: -3.5 }, fdv: 7.5e8, marketCap: 7.5e8, pairCreatedAt: 1729000000000,
  ...o,
});

function stubFetch(routes) {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    for (const [re, body, status = 200] of routes) {
      if (re.test(url)) return { ok: status >= 200 && status < 300, status, json: async () => (typeof body === 'function' ? body(url) : body) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  f.calls = calls;
  return f;
}

test('claves dex: solo contratos de Solana válidos', () => {
  assert.equal(D.keyOf(MINT_A), `dex:${MINT_A}`);
  assert.equal(D.isKey(`dex:${MINT_A}`), true);
  assert.equal(D.mintOf(`dex:${MINT_A}`), MINT_A);
  for (const bad of ['BTCUSDT', 'dex:', 'dex:0OIl', `dex:${MINT_A}/../x`, `dex:${MINT_A}<`, null]) assert.equal(D.isKey(bad), false, String(bad));
  for (const t of D.DEFAULT_TOKENS) assert.match(t.mint, D.MINT_RE, t.symbol);
});

test('normalizePair: convierte números, rechaza otras cadenas y datos incompletos, y no acepta enlaces externos', () => {
  const p = D.normalizePair(pair());
  assert.equal(p.mint, MINT_A);
  assert.equal(p.priceUsd, 0.7512);
  assert.equal(p.liquidityUsd, 25000000);
  assert.equal(p.change24, -3.5);
  assert.equal(p.pairAddress, POOL_1);
  assert.equal(D.normalizePair(pair({ chainId: 'ethereum' })), null);
  assert.equal(D.normalizePair(pair({ priceUsd: '0' })), null);
  assert.equal(D.normalizePair(pair({ priceUsd: undefined })), null);
  assert.equal(D.normalizePair(pair({ pairAddress: 'x' })), null);
  assert.equal(D.normalizePair(pair({ baseToken: { address: 'nope' } })), null);
  assert.equal(D.normalizePair(pair({ liquidity: undefined })).liquidityUsd, null);
  assert.equal(D.normalizePair(pair({ url: 'javascript:alert(1)' })).url, `https://dexscreener.com/solana/${POOL_1}`);
  assert.equal(D.normalizePair(pair({ marketCap: undefined })).marketCap, 7.5e8); // usa fdv
});

test('fetchTokens: elige el par con más liquidez de cada moneda y agrupa de 30 en 30', async () => {
  const f = stubFetch([[/tokens\/v1\/solana\//, () => [
    pair({ pairAddress: POOL_1, liquidity: { usd: 1000 } }),
    pair({ pairAddress: POOL_2, liquidity: { usd: 9_000_000 } }),
    pair({ pairAddress: POOL_3, baseToken: { address: MINT_B, symbol: 'POPCAT', name: 'Popcat' }, priceUsd: '0.3' }),
    pair({ chainId: 'base' }),
  ]]]);
  const out = await D.fetchTokens([MINT_A, MINT_B, MINT_A, 'malo'], { fetchImpl: f });
  assert.equal(out[MINT_A].pairAddress, POOL_2);
  assert.equal(out[MINT_B].symbol, 'POPCAT');
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0], new RegExp(`/tokens/v1/solana/${MINT_A},${MINT_B}$`));

  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const many = Array.from({ length: 65 }, (_, i) => MINT_A.slice(0, -2) + B58[i % 58] + B58[Math.floor(i / 58)]);
  assert.equal(new Set(many).size, 65);
  const f2 = stubFetch([[/tokens\/v1/, []]]);
  await D.fetchTokens(many, { fetchImpl: f2 });
  assert.equal(f2.calls.length, 3);
});

test('search: una entrada por moneda, solo Solana, ordenada por liquidez', async () => {
  const f = stubFetch([[/latest\/dex\/search\?q=pop%20cat/, { schemaVersion: '1.0.0', pairs: [
    pair({ pairAddress: POOL_1, baseToken: { address: MINT_B, symbol: 'POPCAT', name: 'Popcat' }, liquidity: { usd: 5e6 } }),
    pair({ pairAddress: POOL_2, baseToken: { address: MINT_B, symbol: 'POPCAT', name: 'Popcat' }, liquidity: { usd: 1e5 } }),
    pair({ pairAddress: POOL_3, liquidity: { usd: 2e7 } }),
    pair({ chainId: 'bsc' }),
  ] }]]);
  const r = await D.search('pop cat', { fetchImpl: f });
  assert.deepEqual(r.map((x) => [x.mint, x.pairAddress]), [[MINT_A, POOL_3], [MINT_B, POOL_1]]);
  assert.deepEqual(await D.search(' x ', { fetchImpl: f }), []);
});

test('fetchCandles: ordena, quita duplicados, marca la vela en curso y pide la temporalidad correcta', async () => {
  const H = 3600;
  const now = Date.UTC(2026, 10, 28, 12, 30);
  const t = (k) => Date.UTC(2026, 10, 28, 12) / 1000 - k * H;
  const list = [[t(0), 1, 1.2, 0.9, 1.1, 50], [t(1), 1, 1.1, 0.95, 1, 40], [t(1), 1, 1.1, 0.95, 1, 40], [t(2), '0.9', 1, 0.8, 1, '30'], [t(3), 0, 1, 1, 1, 1], 'basura'];
  const f = stubFetch([[/geckoterminal/, { data: { attributes: { ohlcv_list: list } } }]]);
  const cs = await D.fetchCandles(POOL_1, '1h', 500, { fetchImpl: f, now: () => now });
  assert.deepEqual(cs.map((c) => c.time), [t(2), t(1), t(0)]);
  assert.equal(cs[0].open, 0.9);
  assert.equal(cs[0].volume, 30);
  assert.deepEqual(cs.map((c) => c.closed), [true, true, false]);
  assert.match(f.calls[0], new RegExp(`/networks/solana/pools/${POOL_1}/ohlcv/hour\\?aggregate=1&limit=500&currency=usd$`));
  await D.fetchCandles(POOL_1, '15m', 5000, { fetchImpl: f, now: () => now });
  assert.match(f.calls[1], /ohlcv\/minute\?aggregate=15&limit=1000/);
  await D.fetchCandles(POOL_1, '4h', 10, { fetchImpl: f, now: () => now });
  assert.match(f.calls[2], /ohlcv\/hour\?aggregate=4&limit=10/);
  await assert.rejects(D.fetchCandles('../x', '1h', 10, { fetchImpl: f }), /Par no válido/);
  const bad = stubFetch([[/geckoterminal/, { data: {} }]]);
  await assert.rejects(D.fetchCandles(POOL_1, '1h', 10, { fetchImpl: bad }), /inesperada/);
});

test('errores: límite de consultas, HTTP y red se distinguen', async () => {
  await assert.rejects(D.fetchTokens([MINT_A], { fetchImpl: stubFetch([[/./, {}, 429]]) }), (e) => e.code === 'rate-limit');
  await assert.rejects(D.fetchTokens([MINT_A], { fetchImpl: stubFetch([[/./, {}, 500]]) }), (e) => e.code === 'http' && e.status === 500);
  await assert.rejects(D.fetchTokens([MINT_A], { fetchImpl: async () => { throw new TypeError('Failed to fetch'); } }), (e) => e.code === 'network');
});
