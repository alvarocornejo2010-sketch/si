const test = require('node:test');
const assert = require('node:assert/strict');
const { runChecks, summarize, format } = require('../tools/check-connectivity.js');
const MarketData = require('../js/data.js');

const klines = [[1700000000000, '1', '2', '0.5', '1.5', '10', 1700003599999, '0', 1, '0', '0', '0']];
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const fail = (status) => ({ ok: false, status, json: async () => ({}) });

// Respuestas válidas de cada alternativa, con su formato real.
const GOOD = {
  'api.kraken.com': { error: [], result: { XXBTZUSD: [[1700000000, '1', '2', '0.5', '1.5']], last: 1 } },
  'api.exchange.coinbase.com': [[1700000000, 1, 2, 1.5, 1.2, 10]],
  'api.bybit.com': { retCode: 0, result: { list: [['1700000000000', '1', '2', '0.5', '1.5', '10', '15']] } },
  'www.okx.com': { code: '0', data: [['1700000000000', '1', '2', '0.5', '1.5', '10']] },
};

function fakeFetch(map) {
  return async (url) => {
    const host = new URL(url).host;
    const handler = map[host];
    if (handler === 'throw') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    if (typeof handler === 'function') return handler(url);
    return handler || fail(404);
  };
}

const [VISION, COM, US] = MarketData.HOSTS.map((h) => h.replace('https://', ''));

test('todas las direcciones de Binance de la app se comprueban, en el mismo orden que usa la app', async () => {
  const urls = [];
  await runChecks({ fetch: async (u) => { urls.push(u); return fail(500); } });
  const binance = urls.filter((u) => u.includes('/api/v3/klines'));
  assert.deepEqual(binance.map((u) => new URL(u).host), [VISION, COM, US]);
});

test('con Binance accesible por la dirección principal lo dice y no da error', async () => {
  const results = await runChecks({ fetch: fakeFetch({ [VISION]: ok(klines), [COM]: ok(klines), [US]: ok(klines), ...Object.fromEntries(Object.entries(GOOD).map(([h, b]) => [h, ok(b)])) }) });
  const s = summarize(results);
  assert.equal(s.code, 0);
  assert.match(s.lines[0], new RegExp(`Binance responde. La app usará ${VISION.replace(/\./g, '\\.')}`));
  assert.match(s.lines[1], /Kraken, Coinbase, Bybit, OKX/);
});

test('HTTP 451 en todas las direcciones: explica la causa y sugiere alternativas', async () => {
  const results = await runChecks({ fetch: fakeFetch({ [VISION]: fail(451), [COM]: fail(451), [US]: fail(451), 'api.kraken.com': ok(GOOD['api.kraken.com']) }) });
  const s = summarize(results);
  assert.equal(s.code, 2);
  assert.match(s.lines.join('\n'), /Ninguna dirección de Binance responde/);
  assert.match(s.lines.join('\n'), /451 significa que Binance considera restringida/);
  assert.match(s.lines.join('\n'), /Alternativas que responden: Kraken\./);
  assert.match(format(results), /bloqueado por ubicación \(HTTP 451\)/);
});

test('si solo responde Binance.US avisa de que es otro mercado', async () => {
  const results = await runChecks({ fetch: fakeFetch({ [VISION]: fail(451), [COM]: fail(451), [US]: ok(klines) }) });
  const s = summarize(results);
  assert.equal(s.code, 0);
  assert.match(s.lines.join('\n'), /otro mercado/);
});

test('sin conexión de red lo distingue de un bloqueo por ubicación', async () => {
  const results = await runChecks({ fetch: fakeFetch({ [VISION]: 'throw', [COM]: 'throw', [US]: 'throw' }) });
  const s = summarize(results);
  assert.equal(s.code, 2);
  assert.match(s.lines.join('\n'), /No hay conexión con Binance/);
  assert.doesNotMatch(s.lines.join('\n'), /451/);
  assert.match(format(results), /sin conexión \(ENOTFOUND\)/);
});

test('una respuesta con formato inesperado no se da por buena', async () => {
  const results = await runChecks({ fetch: fakeFetch({ [VISION]: ok({ msg: 'otra cosa' }), [COM]: ok([]), [US]: ok('texto') }) });
  assert.ok(results.filter((r) => r.group === 'binance').every((r) => !r.ok));
  assert.match(format(results), /formato inesperado/);
});

test('una dirección que no contesta a tiempo se marca como tal y no bloquea al resto', async () => {
  const results = await runChecks({ timeoutMs: 30, fetch: (u, init) => (u.includes('binance.vision') ? new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('abort'), { name: 'AbortError' })))) : Promise.resolve(ok(klines))) });
  const vision = results.find((r) => r.name === VISION);
  assert.equal(vision.ok, false);
  assert.match(vision.note, /sin respuesta/);
  assert.ok(results.find((r) => r.name === COM).ok);
});

test('memecoins: verifica cada contrato en DexScreener (símbolo incluido) y GeckoTerminal', async () => {
  const Dex = require('../js/dex.js');
  const POOL = 'Bzc9NZfMqkXR6fz1DBph7BDf9BroyEf6pnzESP7v5iiw';
  const pairOf = (mint, symbol) => [{ chainId: 'solana', pairAddress: POOL, baseToken: { address: mint, symbol }, priceUsd: '1', liquidity: { usd: 1e6 } }];
  const [first, second] = Dex.DEFAULT_TOKENS;
  const results = await runChecks({
    fetch: fakeFetch({
      'api.dexscreener.com': (url) => {
        const mint = url.split('/').pop();
        if (mint === second.mint) return ok(pairOf(mint, 'COPIA')); // otro símbolo: no se da por buena
        const t = Dex.DEFAULT_TOKENS.find((x) => x.mint === mint);
        return ok(pairOf(mint, t.symbol.toLowerCase()));
      },
      'api.geckoterminal.com': ok({ data: [{ attributes: { address: POOL } }] }),
    }),
  });
  const meme = results.filter((r) => r.group === 'memecoins');
  assert.equal(meme.length, Dex.DEFAULT_TOKENS.length + 1);
  assert.equal(meme.find((r) => r.name === `DexScreener ${first.symbol}`).ok, true);
  assert.equal(meme.find((r) => r.name === `DexScreener ${second.symbol}`).ok, false);
  assert.equal(meme.find((r) => r.name === 'GeckoTerminal').ok, true);
  const { lines } = summarize(results);
  assert.ok(lines.some((l) => l.includes(`${Dex.DEFAULT_TOKENS.length - 1} de ${Dex.DEFAULT_TOKENS.length} contratos`) && l.includes(second.symbol)), lines.join('\n'));
  assert.match(format(results), /Memecoins de Solana/);
});
