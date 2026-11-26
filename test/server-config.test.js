const test = require('node:test');
const assert = require('node:assert/strict');
const { parseConfig, publicConfig, DEFAULT_SYMBOLS } = require('../server/config.js');

test('valores por defecto sensatos', () => {
  const c = parseConfig({});
  assert.deepEqual(c.symbols, DEFAULT_SYMBOLS);
  assert.deepEqual(c.intervals, ['1h']);
  assert.equal(c.dataSource, 'binance');
  assert.equal(c.port, 8080);
  assert.equal(c.host, '127.0.0.1', 'en local solo escucha en la propia máquina');
  assert.equal(c.cycleDelaySec, 5);
  assert.equal(c.alertAvoid, false, 'el aviso de "evitar" está desactivado por defecto');
  assert.deepEqual(c.strategy, { enterScore: 45, atrStop: 1.5, atrTarget: 3 });
  assert.equal(c.telegram, null);
  assert.deepEqual(c.remoteModels, []);
});

test('escucha en todas las interfaces en Render, o si se pide expresamente', () => {
  assert.equal(parseConfig({ RENDER: 'true' }).host, '0.0.0.0');
  assert.equal(parseConfig({ HOST: '0.0.0.0' }).host, '0.0.0.0');
  assert.equal(parseConfig({ RENDER: 'true', HOST: '127.0.0.1' }).host, '127.0.0.1', 'lo explícito manda');
});

test('lee pares y temporalidades, normalizando mayúsculas y espacios', () => {
  const c = parseConfig({ SYMBOLS: 'btcusdt, ethusdt ,SOLUSDT', INTERVALS: '1h, 1d', ALERT_AVOID: 'true', DATA_SOURCE: 'DEMO', ENTER_SCORE: '50' });
  assert.deepEqual(c.symbols, ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
  assert.deepEqual(c.intervals, ['1h', '1d']);
  assert.equal(c.alertAvoid, true);
  assert.equal(c.dataSource, 'demo');
  assert.equal(c.strategy.enterScore, 50);
});

test('los valores booleanos admiten las formas habituales de decir que no', () => {
  for (const v of ['false', 'FALSE', '0', 'no', 'off']) assert.equal(parseConfig({ ALERT_AVOID: v }).alertAvoid, false, v);
  for (const v of ['true', '1', 'yes']) assert.equal(parseConfig({ ALERT_AVOID: v }).alertAvoid, true, v);
});

test('informa de todos los errores a la vez, en español', () => {
  assert.throws(() => parseConfig({ SYMBOLS: 'bad!,ok', INTERVALS: '7m', ENTER_SCORE: '500', DATA_SOURCE: 'otra', PORT: 'abc' }), (e) => {
    for (const frag of ['SYMBOLS contiene un par no válido: "BAD!"', 'INTERVALS contiene una temporalidad no válida: "7m"', 'ENTER_SCORE debe ser un número entre 20 y 90', 'DATA_SOURCE debe ser', 'PORT debe ser un número']) {
      assert.ok(e.message.includes(frag), `falta: ${frag}\n${e.message}`);
    }
    return true;
  });
  assert.throws(() => parseConfig({ SYMBOLS: ',' }), /SYMBOLS no puede estar vacío/);
  assert.throws(() => parseConfig({ SYMBOLS: Array.from({ length: 31 }, (_, i) => `A${i}USDT`).join(',') }), /como máximo 30/);
});

test('Telegram exige token y chat juntos, y la configuración pública no revela secretos', () => {
  assert.throws(() => parseConfig({ TELEGRAM_BOT_TOKEN: 'x' }), /TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID a la vez/);
  assert.throws(() => parseConfig({ TELEGRAM_CHAT_ID: '1' }), /a la vez/);
  const c = parseConfig({ TELEGRAM_BOT_TOKEN: '123:SECRETO', TELEGRAM_CHAT_ID: '99', REMOTE_MODELS: JSON.stringify([{ id: 'm1', url: 'https://modelo.test?key=SECRETO-URL' }]) });
  assert.deepEqual(c.telegram, { token: '123:SECRETO', chatId: '99' });
  const shown = JSON.stringify(publicConfig(c));
  assert.ok(!shown.includes('SECRETO'), 'ni el token ni la URL de un modelo (puede llevar claves) salen en la config pública');
  assert.equal(publicConfig(c).telegram, true);
});

test('modelos remotos: se validan y se acotan', () => {
  const c = parseConfig({ REMOTE_MODELS: JSON.stringify([{ id: 'xgb-1h', name: 'XGB', url: 'http://localhost:8765', version: '3', weight: 9, intervals: ['1h'] }]) });
  assert.deepEqual(c.remoteModels, [{ id: 'xgb-1h', name: 'XGB', url: 'http://localhost:8765', version: '3', weight: 5, intervals: ['1h'] }]);
  assert.throws(() => parseConfig({ REMOTE_MODELS: 'no es json' }), /REMOTE_MODELS no es válido/);
  assert.throws(() => parseConfig({ REMOTE_MODELS: '{}' }), /debe ser una lista/);
  assert.throws(() => parseConfig({ REMOTE_MODELS: JSON.stringify([{ id: 'Mal Id', url: 'http://x' }]) }), /necesita "id"/);
  assert.throws(() => parseConfig({ REMOTE_MODELS: JSON.stringify([{ id: 'ok', url: 'ftp://x' }]) }), /necesita "id".*"url" http/);
});

test('la base de datos va dentro de DATA_DIR', () => {
  const c = parseConfig({ DATA_DIR: '/var/data' });
  assert.equal(c.dataDir, '/var/data');
  assert.equal(c.dbFile, '/var/data/radar.sqlite');
});
