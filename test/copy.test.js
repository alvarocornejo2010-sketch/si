const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../js/copy.js');

const W = '96sErVjEN7LNJ6Uvj63bdRWZxNuBngj56fnT9biHLKBf';
const OTHER = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';
const M = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump';
const M2 = 'Df6yfrKC8kZE3KNkrHERKzAetSxbrWeniQfyJY4Jpump';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SIG = (n) => '5'.repeat(80) + String.fromCharCode(65 + n);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);

const bal = (mint, owner, ui, idx = 1) => ({ accountIndex: idx, mint, owner, uiTokenAmount: { uiAmountString: String(ui), decimals: 6 } });
function tx({ sol = [10e9, 10e9], pre = [], post = [], err = null, fee = 5000, keys = [{ pubkey: W, signer: true }, { pubkey: OTHER }], sig = SIG(0), blockTime = 1764300000 }) {
  return { blockTime, transaction: { signatures: [sig], message: { accountKeys: keys } }, meta: { err, fee, preBalances: [sol[0], 0], postBalances: [sol[1], 0], preTokenBalances: pre, postTokenBalances: post } };
}

test('compra en pump.fun pagando SOL: cantidad, dólares y precio (sin contar la comisión de red)', () => {
  const ev = C.parseSwap(tx({ sol: [10e9, 10e9 - 1e9 - 5000], post: [bal(M, W, 35000)] }), W, 200);
  assert.equal(ev.side, 'buy');
  assert.equal(ev.mint, M);
  assert.equal(ev.quote, 'SOL');
  close(ev.quoteAmount, 1);
  close(ev.usd, 200);
  close(ev.tokenAmount, 35000);
  close(ev.priceUsd, 200 / 35000);
  assert.equal(ev.time, 1764300000000);
  assert.equal(ev.signature, SIG(0));
  assert.equal(ev.soldFraction, null);
});

test('venta de la mitad cobrando en SOL envuelto (WSOL): fracción vendida', () => {
  const ev = C.parseSwap(tx({ sol: [10e9, 10e9 - 5000], pre: [bal(M, W, 35000), bal(C.WSOL, W, 0, 2)], post: [bal(M, W, 17500), bal(C.WSOL, W, 0.6, 2)] }), W, 200);
  assert.equal(ev.side, 'sell');
  close(ev.quoteAmount, 0.6);
  close(ev.usd, 120);
  close(ev.soldFraction, 0.5);
  const all = C.parseSwap(tx({ sol: [10e9, 10.5e9 - 5000], pre: [bal(M, W, 35000)], post: [] }), W, 200);
  close(all.soldFraction, 1);
});

test('compra pagando USDC: el dólar es el USDC y no hace falta el precio de SOL', () => {
  const ev = C.parseSwap(tx({ pre: [bal(USDC, W, 500, 2)], post: [bal(USDC, W, 300, 2), bal(M, W, 1000)] }), W, null);
  assert.equal(ev.quote, 'USDC');
  close(ev.usd, 200);
  close(ev.priceUsd, 0.2);
});

test('se ignoran transferencias, intercambios entre memecoins, fallidas, ajenas y polvo', () => {
  assert.equal(C.parseSwap(tx({ pre: [bal(M, W, 100)], post: [bal(M, W, 0)] }), W, 200), null); // transferencia sin cobro
  assert.equal(C.parseSwap(tx({ pre: [bal(M, W, 100)], post: [bal(M2, W, 50)] }), W, 200), null); // memecoin por memecoin
  assert.equal(C.parseSwap(tx({ sol: [10e9, 9e9], post: [bal(M, W, 10)], err: { InstructionError: [0, 'x'] } }), W, 200), null);
  assert.equal(C.parseSwap(tx({ sol: [10e9, 9e9], post: [bal(M, OTHER, 10)] }), W, 200), null); // la moneda la recibe otro
  assert.equal(C.parseSwap(tx({ sol: [10e9, 9e9], post: [bal(M, W, 10)], keys: [{ pubkey: OTHER }] }), W, 200), null);
  assert.equal(C.parseSwap(tx({ sol: [10e9, 10e9 - 1e6 - 5000], post: [bal(M, W, 10)] }), W, 200), null); // 0,001 SOL = 0,20 $
  assert.equal(C.parseSwap(null, W, 200), null);
  // cuentas como texto (encoding json) también valen
  const ev = C.parseSwap(tx({ sol: [10e9, 9e9 - 5000], post: [bal(M, W, 10)], keys: [W, OTHER] }), W, 200);
  assert.equal(ev.side, 'buy');
});

function rpcStub(handlers) {
  const calls = [];
  const f = async (url, init) => {
    const req = JSON.parse(init.body);
    calls.push(req);
    const result = handlers[req.method](req.params);
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: req.id, result }) };
  };
  f.calls = calls;
  return f;
}

test('poll: la primera vez solo fija el punto de partida; después devuelve las nuevas de la más antigua a la más nueva', async () => {
  const sigs = [{ signature: SIG(3) }, { signature: SIG(2), err: { x: 1 } }, { signature: SIG(1) }];
  const txs = {
    [SIG(3)]: tx({ sig: SIG(3), sol: [10e9, 9e9 - 5000], post: [bal(M, W, 10)], blockTime: 3 }),
    [SIG(1)]: tx({ sig: SIG(1), sol: [10e9, 10e9 - 5000], pre: [bal(M, W, 50)], post: [] , blockTime: 1}),
  };
  txs[SIG(1)].meta.postBalances[0] = 11e9 - 5000;
  const f = rpcStub({ getSignaturesForAddress: (p) => (p[1].until ? sigs : sigs.slice(0, 1)), getTransaction: (p) => txs[p[0]] });
  const first = await C.poll({ wallet: W, solUsd: 200, fetchImpl: f });
  assert.deepEqual(first, { events: [], lastSig: SIG(3), skipped: 0 });
  assert.equal(f.calls.length, 1);
  const next = await C.poll({ wallet: W, lastSig: SIG(0), solUsd: 200, fetchImpl: f });
  assert.deepEqual(next.events.map((e) => [e.signature, e.side]), [[SIG(1), 'sell'], [SIG(3), 'buy']]);
  assert.equal(next.lastSig, SIG(3));
  assert.equal(f.calls.filter((c) => c.method === 'getTransaction').length, 2); // la fallida no se descarga
  assert.equal(f.calls[1].params[1].until, SIG(0));
  const limited = await C.poll({ wallet: W, lastSig: SIG(0), solUsd: 200, fetchImpl: f, maxTx: 1 });
  assert.deepEqual(limited.events.map((e) => e.signature), [SIG(3)]);
  assert.equal(limited.skipped, 1);
  await assert.rejects(C.poll({ wallet: 'no', fetchImpl: f }), /no válida/);
});

test('rpc: errores de límite, prohibido, RPC y red se distinguen; solo https', async () => {
  const st = (status, body = {}) => async () => ({ ok: status < 300, status, json: async () => body });
  await assert.rejects(C.rpc(C.DEFAULT_RPC, 'x', [], { fetchImpl: st(429) }), (e) => e.code === 'rate-limit');
  await assert.rejects(C.rpc(C.DEFAULT_RPC, 'x', [], { fetchImpl: st(403) }), (e) => e.code === 'forbidden');
  await assert.rejects(C.rpc(C.DEFAULT_RPC, 'x', [], { fetchImpl: st(200, { error: { message: 'boom' } }) }), (e) => e.code === 'rpc' && /boom/.test(e.message));
  await assert.rejects(C.rpc(C.DEFAULT_RPC, 'x', [], { fetchImpl: async () => { throw new TypeError('x'); } }), (e) => e.code === 'network');
  await assert.rejects(C.rpc('http://inseguro', 'x', [], { fetchImpl: st(200) }), (e) => e.code === 'bad-rpc');
});

test('statsByWallet: resultado de copiar a cada trader', () => {
  const s = C.statsByWallet([
    { status: 'closed', pnl: 30, amount: 100, copy: { wallet: 'A' } },
    { status: 'closed', pnl: -10, amount: 100, copy: { wallet: 'A' } },
    { status: 'open', amount: 100, copy: { wallet: 'A' } },
    { status: 'closed', pnl: 5, amount: 100 },
  ]);
  assert.deepEqual(s.A, { open: 1, closed: 2, wins: 1, pnl: 20, invested: 200, winRate: 50 });
  assert.equal(Object.keys(s).length, 1);
  for (const w of C.SUGGESTED_WALLETS) assert.match(w.address, C.ADDR_RE);
});
