// Vigilante de copytrading del servidor: revisa las billeteras de COPY_WALLETS y avisa por Telegram de cada
// compra o venta, aunque nadie tenga la web abierta. No opera: solo avisa (la copia simulada la hace la web).
const Copy = require('../js/copy.js');
const Dex = require('../js/dex.js');

function messageFor(ev, name, symbol) {
  const usd = ev.usd ? ` por $${ev.usd.toFixed(2)}` : '';
  const what = ev.side === 'buy' ? 'compró' : `vendió${ev.soldFraction ? ` el ${Math.round(ev.soldFraction * 100)} % de` : ''}`;
  return `${ev.side === 'buy' ? '🟢' : '🔴'} ${name} ${what} ${symbol}${usd}\nhttps://dexscreener.com/solana/${ev.mint}`;
}

/**
 * @param {{wallets:{name:string,address:string}[], rpcUrl:string, everySec:number, notifier:{send:(t:string)=>Promise<void>},
 *          solPrice:()=>Promise<number|null>, log?:Function, fetchImpl?:Function}} opts
 */
function createCopyWatch({ wallets, rpcUrl, everySec, notifier, solPrice, log = () => {}, fetchImpl }) {
  const lastSig = {};
  let timer = null;
  let running = null;
  let sent = 0;

  async function tick() {
    const sol = await solPrice().catch(() => null);
    const found = [];
    for (const w of wallets) {
      try {
        const r = await Copy.poll({ rpcUrl, wallet: w.address, lastSig: lastSig[w.address], solUsd: sol, fetchImpl });
        lastSig[w.address] = r.lastSig;
        for (const ev of r.events) found.push({ ev, name: w.name });
      } catch (e) {
        log('warn', `Copytrading: no se pudo revisar ${w.name}: ${e.message}`);
      }
    }
    if (!found.length) return;
    let meta = {};
    try {
      meta = await Dex.fetchTokens(found.map((f) => f.ev.mint), { fetchImpl });
    } catch (_) {
      /* sin símbolo: se usa el contrato abreviado */
    }
    for (const { ev, name } of found) {
      const symbol = meta[ev.mint] ? meta[ev.mint].symbol : `${ev.mint.slice(0, 4)}…${ev.mint.slice(-4)}`;
      try {
        await notifier.send(messageFor(ev, name, symbol));
        sent++;
      } catch (e) {
        log('warn', `Copytrading: aviso no enviado: ${e.message}`);
      }
    }
    log('info', `Copytrading: ${found.length} operación(es) nueva(s) de los traders seguidos.`);
  }

  const run = () => {
    if (running) return running;
    running = tick()
      .catch((e) => log('error', `Copytrading: ${e.message}`))
      .finally(() => (running = null));
    return running;
  };

  return {
    start() {
      run(); // la primera vuelta solo fija el punto de partida de cada billetera
      timer = setInterval(run, everySec * 1000);
      if (timer.unref) timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      await running;
    },
    run,
    get sent() {
      return sent;
    },
  };
}

/** "Nombre:dirección,Nombre:dirección" -> [{ name, address }]. Lanza un error si alguna no es válida. */
function parseWallets(raw) {
  if (!raw || !String(raw).trim()) return [];
  return String(raw)
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((item) => {
      const i = item.lastIndexOf(':');
      const name = (i > 0 ? item.slice(0, i) : '').trim();
      const address = (i >= 0 ? item.slice(i + 1) : item).trim();
      if (!Copy.ADDR_RE.test(address)) throw new Error(`COPY_WALLETS tiene una dirección no válida: "${address}"`);
      return { name: (name || `${address.slice(0, 4)}…${address.slice(-4)}`).slice(0, 30), address };
    });
}

module.exports = { createCopyWatch, parseWallets, messageFor };
