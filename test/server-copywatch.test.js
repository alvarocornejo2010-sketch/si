const test = require('node:test');
const assert = require('node:assert/strict');
const { createCopyWatch, parseWallets, messageFor } = require('../server/copywatch.js');
const { parseConfig, publicConfig } = require('../server/config.js');

const W = '96sErVjEN7LNJ6Uvj63bdRWZxNuBngj56fnT9biHLKBf';
const W2 = 'MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5';
const M = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump';
const POOL = 'Bzc9NZfMqkXR6fz1DBph7BDf9BroyEf6pnzESP7v5iiw';
const SIG = (n) => '5'.repeat(80) + String.fromCharCode(65 + n);

function chain() {
  let sigs = [{ signature: SIG(0) }];
  const txs = {};
  return {
    buy(n, sol, tokens) {
      txs[SIG(n)] = {
        blockTime: 1764300000 + n,
        transaction: { signatures: [SIG(n)], message: { accountKeys: [{ pubkey: W }] } },
        meta: { err: null, fee: 5000, preBalances: [100e9], postBalances: [100e9 - sol * 1e9 - 5000], preTokenBalances: [], postTokenBalances: [{ accountIndex: 1, mint: M, owner: W, uiTokenAmount: { uiAmountString: String(tokens), decimals: 6 } }] },
      };
      sigs = [{ signature: SIG(n) }, ...sigs];
    },
    fetch: async (url, init) => {
      if (url.includes('dexscreener')) {
        return { ok: true, status: 200, json: async () => [{ chainId: 'solana', pairAddress: POOL, baseToken: { address: M, symbol: 'Fartcoin' }, priceUsd: '0.8', liquidity: { usd: 1e6 } }] };
      }
      const req = JSON.parse(init.body);
      let result = null;
      if (req.method === 'getSignaturesForAddress') {
        const until = req.params[1].until;
        if (req.params[0] !== W) result = [];
        else if (!until) result = sigs.slice(0, 1);
        else result = sigs.slice(0, sigs.findIndex((s) => s.signature === until));
      } else result = txs[req.params[0]];
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: req.id, result }) };
    },
  };
}

test('parseWallets: nombre opcional, valida direcciones', () => {
  assert.deepEqual(parseWallets(`Orangie:${W}, ${W2}`), [{ name: 'Orangie', address: W }, { name: 'MEW1…6dPP5'.replace('6dPP5', W2.slice(-4)), address: W2 }]);
  assert.deepEqual(parseWallets(''), []);
  assert.throws(() => parseWallets('Malo:abc'), /no válida/);
});

test('config: COPY_WALLETS y la dirección RPC (que puede llevar clave) no salen en la configuración pública', () => {
  const cfg = parseConfig({ COPY_WALLETS: `Orangie:${W}`, COPY_RPC_URL: 'https://rpc.example/?api-key=SECRETO' });
  assert.equal(cfg.copy.everySec, 60);
  const pub = JSON.stringify(publicConfig(cfg));
  assert.ok(!pub.includes('SECRETO') && !pub.includes(W));
  assert.deepEqual(publicConfig(cfg).copyWallets, ['Orangie']);
  assert.equal(parseConfig({}).copy, null);
  assert.throws(() => parseConfig({ COPY_POLL_SEC: '5' }), /COPY_POLL_SEC/);
});

test('avisa por Telegram de las operaciones nuevas, no de las anteriores al arranque', async () => {
  const c = chain();
  const sent = [];
  const watch = createCopyWatch({
    wallets: [{ name: 'Orangie', address: W }, { name: 'Otro', address: W2 }],
    rpcUrl: 'https://rpc.example',
    everySec: 60,
    notifier: { send: async (t) => sent.push(t) },
    solPrice: async () => 200,
    fetchImpl: c.fetch,
  });
  await watch.run(); // punto de partida
  assert.equal(sent.length, 0);
  c.buy(1, 1.5, 300000);
  await watch.run();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Orangie compró Fartcoin por \$300\.00/);
  assert.match(sent[0], new RegExp(`dexscreener\\.com/solana/${M}`));
  await watch.run(); // sin novedades
  assert.equal(sent.length, 1);
  assert.equal(watch.sent, 1);
});

test('un fallo de Telegram o del RPC se registra y no detiene el vigilante', async () => {
  const c = chain();
  const logs = [];
  const watch = createCopyWatch({
    wallets: [{ name: 'Orangie', address: W }],
    rpcUrl: 'https://rpc.example',
    everySec: 60,
    notifier: { send: async () => { throw new Error('Telegram caído'); } },
    solPrice: async () => { throw new Error('sin precio'); },
    fetchImpl: c.fetch,
    log: (lvl, t) => logs.push(`${lvl} ${t}`),
  });
  await watch.run();
  c.buy(1, 1, 1000);
  await watch.run();
  assert.ok(logs.some((l) => /aviso no enviado: Telegram caído/.test(l)));
  const broken = createCopyWatch({ wallets: [{ name: 'X', address: W }], rpcUrl: 'https://rpc.example', everySec: 60, notifier: { send: async () => {} }, solPrice: async () => 1, fetchImpl: async () => { throw new TypeError('x'); }, log: (l, t) => logs.push(t) });
  await broken.run();
  assert.ok(logs.some((l) => /no se pudo revisar X/.test(l)));
});

test('messageFor: venta parcial', () => {
  assert.equal(messageFor({ side: 'sell', soldFraction: 0.5, usd: 120, mint: M }, 'Orangie', 'Fartcoin'), `🔴 Orangie vendió el 50 % de Fartcoin por $120.00\nhttps://dexscreener.com/solana/${M}`);
});
