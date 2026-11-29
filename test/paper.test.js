const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../js/paper.js');

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);
const T0 = Date.UTC(2026, 10, 28, 10, 20);

/** Pool de producto constante independiente: x dólares, y monedas. */
function pool(liquidityUsd, price) {
  let x = liquidityUsd / 2;
  let y = x / price;
  return {
    buy(usd) { const out = (y * usd) / (x + usd); x += usd; y -= out; return out; },
    sell(tokens) { const out = (x * tokens) / (y + tokens); y += tokens; x -= out; return out; },
  };
}

test('Binance: comisión del 0,1 % por lado y 0,05 % de deslizamiento, calculado a mano', () => {
  const b = P.buyFill({ kind: 'binance', amount: 1000, price: 100 });
  close(b.fee, 1);
  close(b.net, 999);
  close(b.fillPrice, 100.05);
  close(b.qty, 999 / 100.05);
  const s = P.sellFill({ kind: 'binance', qty: b.qty, price: 110 });
  close(s.gross, b.qty * 110);
  close(s.proceeds, b.qty * 110 * 0.9995);
  close(s.net, b.qty * 110 * 0.9995 * 0.999);
  // ida y vuelta al mismo precio: se pierde casi un 0,3 % (dos comisiones y dos deslizamientos)
  const flat = P.sellFill({ kind: 'binance', qty: b.qty, price: 100 }).net;
  close(flat, 1000 * (999 / 1000) / 1.0005 * 0.9995 * 0.999);
  assert.ok(flat > 996.9 && flat < 997.1, String(flat));
});

test('DEX: el impacto en el precio coincide exactamente con una pool de producto constante', () => {
  const L = 100000;
  const b = P.buyFill({ kind: 'dex', amount: 1000, price: 1, liquidityUsd: L });
  close(b.fee, 10); // 1 %
  const pl = pool(L, 1);
  close(b.qty, pl.buy(990));
  const pl2 = pool(L, 1);
  const s = P.sellFill({ kind: 'dex', qty: 5000, price: 1, liquidityUsd: L });
  close(s.proceeds, pl2.sell(5000));
  close(s.net, s.proceeds * 0.99);
});

test('DEX: con poca liquidez entrar y salir cuesta mucho; sin liquidez conocida se asume un 2 %', () => {
  const roundTrip = (L) => {
    const b = P.buyFill({ kind: 'dex', amount: 1000, price: 1, liquidityUsd: L });
    return P.sellFill({ kind: 'dex', qty: b.qty, price: 1, liquidityUsd: L }).net;
  };
  const deep = roundTrip(10_000_000);
  const shallow = roundTrip(20_000);
  assert.ok(deep > 977 && deep < 980, String(deep)); // ~2 % de comisiones + 0,1 % mínimo por lado
  assert.ok(shallow < 900, String(shallow)); // en una pool de 20 000 $ pierdes más del 10 % solo por entrar y salir
  const unknown = P.buyFill({ kind: 'dex', amount: 100, price: 1, liquidityUsd: null });
  close(unknown.slip, 0.02);
});

test('open: valida, descuenta el dinero y fija stop y objetivo desde el precio de mercado', () => {
  const acc = P.create(10000, T0);
  assert.match(P.open(acc, { id: 'aaaa1', key: 'SOLUSDT', kind: 'binance', amount: 0, price: 100 }).error, /cuánto dinero/);
  assert.match(P.open(acc, { id: 'aaaa1', key: 'SOLUSDT', kind: 'binance', amount: 20000, price: 100 }).error, /No tienes tanto/);
  assert.match(P.open(acc, { id: 'aaaa1', key: 'SOLUSDT', kind: 'binance', amount: 100, price: null }).error, /precio/);
  assert.match(P.open(acc, { id: 'aaaa1', key: 'SOLUSDT', kind: 'binance', amount: 100, price: 100, stopPct: 120 }).error, /stop/);
  assert.match(P.open(acc, { id: 'aaaa1', key: 'SOLUSDT', kind: 'binance', amount: 100, price: 100, targetPct: -5 }).error, /objetivo/);
  assert.equal(acc.cash, 10000);
  assert.equal(acc.trades.length, 0);
  const r = P.open(acc, { id: 'aaaa1', key: 'SOLUSDT', kind: 'binance', symbol: 'SOL', amount: 2500, price: 100, stopPct: 5, targetPct: 10, now: T0 });
  assert.equal(r.ok, true);
  close(acc.cash, 7500);
  close(r.trade.stop, 95);
  close(r.trade.target, 110);
  assert.equal(r.trade.status, 'open');
  const nostop = P.open(acc, { id: 'aaaa2', key: 'SOLUSDT', kind: 'binance', amount: 100, price: 100, stopPct: null, targetPct: undefined, now: T0 });
  assert.equal(nostop.trade.stop, null);
  assert.equal(nostop.trade.target, null);
});

test('valueOf, close y summary: el dinero cuadra al céntimo', () => {
  const acc = P.create(10000, T0);
  P.open(acc, { id: 'aaaa1', key: 'SOLUSDT', kind: 'binance', amount: 1000, price: 100, now: T0 });
  P.open(acc, { id: 'aaaa2', key: 'dex:x', kind: 'dex', amount: 500, price: 0.01, liquidityUsd: 200000, now: T0 });
  const [dexT, solT] = acc.trades;
  P.mark(solT, 120);
  P.mark(dexT, 0.008, 150000);
  const vSol = P.valueOf(solT);
  const vDex = P.valueOf(dexT);
  close(vSol.net, P.sellFill({ kind: 'binance', qty: solT.qty, price: 120 }).net);
  assert.ok(vSol.pnl > 190 && vSol.pnl < 200, String(vSol.pnl)); // +20 % menos costes
  assert.ok(vDex.pnl < -100, String(vDex.pnl)); // −20 % y además costes del DEX
  let s = P.summary(acc);
  close(s.cash, 8500);
  close(s.equity, 8500 + vSol.net + vDex.net);
  close(s.totalPnl, vSol.pnl + vDex.pnl);
  close(s.unrealized, vSol.pnl + vDex.pnl);
  assert.equal(s.openCount, 2);
  assert.equal(s.winRate, null);

  const closed = P.close(acc, 'aaaa1', { price: 120, now: T0 + 3600e3 });
  close(closed.pnl, vSol.pnl);
  assert.equal(closed.reason, 'manual');
  assert.equal(P.close(acc, 'aaaa1', { price: 130 }), null); // ya cerrada
  s = P.summary(acc);
  close(s.cash, 8500 + vSol.net);
  close(s.realized, vSol.pnl);
  close(s.equity, s.cash + vDex.net);
  close(s.totalPnl, vSol.pnl + vDex.pnl); // cerrar no crea ni destruye dinero
  assert.equal(s.wins, 1);
  assert.equal(s.winRate, 100);
  assert.ok(s.costs > 0);
  // sin stop, una memecoin cuenta entera como dinero en riesgo
  close(s.openRisk, vDex.net);
});

test('scanCandles: stop, objetivo, hueco y vela con ambos (gana el stop); ignora velas anteriores a la entrada', () => {
  const t = { openedAt: T0, stop: 95, target: 110, best: 100, worst: 100 };
  const H = 3600;
  const t0 = Math.floor(T0 / 1000);
  const c = (k, o, h, l, cl) => ({ time: t0 - (t0 % H) + k * H, open: o, high: h, low: l, close: cl });
  // vela de la hora de entrada (empezó antes): se ignora aunque tocara el stop
  assert.equal(P.scanCandles(t, [c(0, 100, 101, 90, 100)]).hit, null);
  const r1 = P.scanCandles(t, [c(1, 100, 104, 98, 103), c(2, 103, 108, 94, 96)]);
  assert.deepEqual(r1.hit, { reason: 'stop', price: 95, time: c(2).time * 1000 });
  close(r1.best, 104);
  const r2 = P.scanCandles(t, [c(1, 100, 111, 99, 109)]);
  assert.equal(r2.hit.reason, 'target');
  assert.equal(r2.hit.price, 110);
  const gap = P.scanCandles(t, [c(1, 92, 93, 80, 85)]);
  assert.deepEqual([gap.hit.reason, gap.hit.price], ['stop', 92]); // abre bajo el stop: peor que el stop
  const gapUp = P.scanCandles(t, [c(1, 115, 120, 112, 118)]);
  assert.deepEqual([gapUp.hit.reason, gapUp.hit.price], ['target', 115]);
  const both = P.scanCandles(t, [c(1, 100, 112, 93, 100)]);
  assert.equal(both.hit.reason, 'stop'); // lo prudente
  const none = P.scanCandles(t, [c(1, 100, 105, 97, 104), c(2, 104, 107, 99, 101)]);
  assert.equal(none.hit, null);
  close(none.best, 107);
  close(none.worst, 97);
  assert.equal(P.scanCandles({ ...t, stop: null, target: null }, [c(1, 100, 500, 1, 2)]).hit, null);
});

test('liveHit e ifHeld', () => {
  const t = { status: 'open', stop: 95, target: 110 };
  assert.deepEqual(P.liveHit(t, 94), { reason: 'stop', price: 94 });
  assert.deepEqual(P.liveHit(t, 111), { reason: 'target', price: 111 });
  assert.equal(P.liveHit(t, 100), null);
  assert.equal(P.liveHit({ ...t, status: 'closed' }, 50), null);
  const acc = P.create(1000, T0);
  P.open(acc, { id: 'aaaa1', key: 'SOLUSDT', kind: 'binance', amount: 1000, price: 100, now: T0 });
  const c = P.close(acc, 'aaaa1', { price: 100, now: T0 + 1 });
  const h = P.ifHeld(c, 150);
  assert.ok(h.pnl > 490 && h.pnl < 500, String(h.pnl));
  close(h.vsActual, h.pnl - c.pnl);
});

test('sanitize: descarta operaciones dañadas y reinicia si el formato no vale', () => {
  const acc = P.create(5000, T0);
  P.open(acc, { id: 'aaaa1', key: 'SOLUSDT', kind: 'binance', amount: 100, price: 100, now: T0 });
  const raw = JSON.parse(JSON.stringify(acc));
  raw.trades.push({ id: 'bad', key: 'x' }, { ...raw.trades[0] }, null);
  const s = P.sanitize(raw, T0);
  assert.equal(s.trades.length, 1);
  assert.equal(s.cash, 4900);
  assert.equal(P.sanitize({ version: 99 }, T0).cash, P.DEFAULT_BALANCE);
  assert.equal(P.sanitize(null, T0).trades.length, 0);
  assert.equal(P.create(-5).startBalance, P.DEFAULT_BALANCE);
});

test('reduce: vender una parte deja el resto abierto y el dinero cuadra', () => {
  const acc = P.create(10000, T0);
  P.open(acc, { id: 'aaaa1', key: 'dex:x', kind: 'dex', amount: 1000, price: 1, liquidityUsd: 1e6, now: T0 });
  const t = acc.trades[0];
  const qty0 = t.qty;
  const before = P.summary(acc);
  const part = P.reduce(acc, 'aaaa1', 0.25, { price: 1.2, liquidityUsd: 1e6, reason: 'copy', now: T0 + 1, newId: 'bbbb1' });
  close(part.qty, qty0 * 0.25);
  close(part.amount, 250);
  assert.equal(part.status, 'closed');
  assert.equal(part.reason, 'copy');
  assert.equal(part.parentId, 'aaaa1');
  close(t.qty, qty0 * 0.75);
  close(t.amount, 750);
  assert.equal(t.status, 'open');
  close(acc.cash, 9000 + part.exitNet);
  // vender el resto al mismo precio: el resultado total es el de vender todo de una vez (salvo el impacto, que es menor por partes)
  P.mark(t, 1.2, 1e6);
  const s = P.summary(acc);
  assert.ok(s.totalPnl > before.totalPnl);
  assert.equal(P.reduce(acc, 'aaaa1', 0.5, { price: 1.2, newId: 'MAL ID' }), null);
  assert.equal(P.reduce(acc, 'aaaa1', 0, { price: 1.2, newId: 'cccc1' }), null);
  const all = P.reduce(acc, 'aaaa1', 1, { price: 1.3, now: T0 + 2 });
  assert.equal(all.id, 'aaaa1');
  assert.equal(acc.trades.filter((x) => x.status === 'open').length, 0);
  assert.equal(P.sanitize(JSON.parse(JSON.stringify(acc))).trades.length, 2);
});
