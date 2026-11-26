const test = require('node:test');
const assert = require('node:assert/strict');
const { createTelegramNotifier } = require('../server/notifier.js');
const { buildAlert, telegramText, pretty } = require('../server/messages.js');

const TOKEN = '123456:SECRET-token_ABC';

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchImpl, calls };
}
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('Telegram: envía el texto al chat indicado', async () => {
  const f = fakeFetch(() => json(200, { ok: true }));
  const n = createTelegramNotifier({ token: TOKEN, chatId: '42', fetchImpl: f.fetchImpl });
  await n.send('hola');
  assert.equal(f.calls[0].url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  assert.equal(f.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { chat_id: '42', text: 'hola', disable_web_page_preview: true });
});

test('Telegram: los errores explican qué pasó y nunca contienen el token', async () => {
  for (const [name, handler] of [
    ['HTTP 401', () => json(401, { ok: false, description: 'Unauthorized' })],
    ['HTTP 400 con ok:false', () => json(400, { ok: false, description: 'Bad Request: chat not found' })],
    ['HTTP 200 pero ok:false', () => json(200, { ok: false, description: 'algo' })],
    ['429', () => json(429, { ok: false, description: 'Too Many Requests: retry after 5' })],
    ['red caída con la URL en el mensaje', () => { throw new TypeError(`fetch failed: https://api.telegram.org/bot${TOKEN}/sendMessage`); }],
  ]) {
    const n = createTelegramNotifier({ token: TOKEN, chatId: '42', fetchImpl: fakeFetch(handler).fetchImpl });
    await assert.rejects(n.send('x'), (e) => {
      assert.ok(!e.message.includes(TOKEN), `${name}: el mensaje filtra el token → ${e.message}`);
      assert.ok(!e.message.includes('SECRET'), `${name}: filtra parte del token`);
      return true;
    });
  }
  const n = createTelegramNotifier({ token: TOKEN, chatId: '42', fetchImpl: fakeFetch(() => json(400, { ok: false, description: 'Bad Request: chat not found' })).fetchImpl });
  await assert.rejects(n.send('x'), /Telegram respondió 400: Bad Request: chat not found/);
});

test('Telegram: si no responde a tiempo, corta y lo dice', async () => {
  const n = createTelegramNotifier({
    token: TOKEN,
    chatId: '42',
    timeoutMs: 20,
    fetchImpl: (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })))),
  });
  await assert.rejects(n.send('x'), /no respondió a tiempo/);
});

test('Telegram: exige token y chat', () => {
  assert.throws(() => createTelegramNotifier({ token: '', chatId: '1' }));
  assert.throws(() => createTelegramNotifier({ token: 'a', chatId: '' }));
});

const analysis = { price: 90512.3, score: 62, plan: { stop: 89700, target: 92100, stopPct: 0.9, targetPct: 1.76 } };

test('mensajes: entrada con precio, stop, objetivo y puntuación', () => {
  const a = buildAlert('entry', 'BTCUSDT', '1h', analysis);
  assert.equal(a.signal, 'ENTRAR');
  assert.equal(a.title, 'BTC/USDT: señal de entrada');
  assert.match(a.body, /Velas de 1 h\./);
  assert.match(a.body, /Precio 90\.512,30\./);
  assert.match(a.body, /Stop 89\.700,00 \(−0,9 %\)/);
  assert.match(a.body, /objetivo 92\.100,00 \(\+1,8 %\)/);
  assert.match(a.body, /Puntuación \+62\./);
});

test('mensajes: salida, evitar y prefijo de datos simulados', () => {
  const exit = buildAlert('exit', 'ETHUSDT', '4h', { ...analysis, score: 8 });
  assert.deepEqual([exit.signal, exit.title], ['ESPERAR', 'ETH/USDT: la entrada pierde fuerza']);
  assert.match(exit.body, /Velas de 4 h\..*bajó a \+8/);
  const avoid = buildAlert('avoid', 'SOLUSDT', '1d', { ...analysis, score: -41 }, { demo: true });
  assert.deepEqual([avoid.signal, avoid.title], ['EVITAR', '[Demo] SOL/USDT: no entres']);
  assert.match(avoid.body, /Velas de 1 día\..*−41/);
});

test('mensajes: texto de Telegram con icono según la señal y enlace opcional', () => {
  const a = buildAlert('entry', 'BTCUSDT', '1h', analysis);
  assert.match(telegramText(a), /^🟢 BTC\/USDT: señal de entrada\nVelas/);
  assert.ok(telegramText(buildAlert('avoid', 'BTCUSDT', '1h', analysis)).startsWith('🔴'));
  assert.ok(telegramText(buildAlert('exit', 'BTCUSDT', '1h', analysis)).startsWith('🟡'));
  assert.ok(telegramText(a, { publicUrl: 'https://x.test' }).endsWith('\nhttps://x.test'));
  assert.ok(!telegramText(a).includes('undefined'));
});

test('mensajes: nombres de pares con distintas divisas', () => {
  assert.equal(pretty('BTCUSDT'), 'BTC/USDT');
  assert.equal(pretty('ETHBTC'), 'ETH/BTC');
  assert.equal(pretty('SOLEUR'), 'SOL/EUR');
  assert.equal(pretty('XYZ'), 'XYZ');
});
