// Prueba de extremo a extremo: el adaptador de la app habla con el servidor Python de ejemplo real.
// Se omite si no hay python3 instalado.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const Strategy = require('../js/strategy.js');
const Features = require('../js/features.js');
const Models = require('../js/models.js');
const { trendCandles } = require('./helpers.js');

const hasPython = spawnSync('python3', ['--version']).status === 0;
const port = 18000 + Math.floor(Math.random() * 1500);
const url = `http://127.0.0.1:${port}`;
let child;

async function waitHealthy() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) return;
    } catch (_) {
      /* aún arrancando */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('El servidor de ejemplo no arrancó');
}

test('servidor de ejemplo: arranca', { skip: !hasPython }, async () => {
  child = spawn('python3', [path.join(__dirname, '..', 'models', 'example_server.py'), '--port', String(port)], { stdio: 'ignore' });
  await waitHealthy();
});

test('servidor de ejemplo: /health informa de nombre, versión y contrato', { skip: !hasPython }, async () => {
  const body = await (await fetch(`${url}/health`)).json();
  assert.equal(body.ok, true);
  assert.equal(body.contract, Models.CONTRACT);
  assert.equal(body.featuresVersion, Features.VERSION);
  assert.ok(body.name && body.version);
});

test('servidor de ejemplo: responde al preflight CORS que hace el navegador', { skip: !hasPython }, async () => {
  const r = await fetch(`${url}/predict`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:8080', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.match(r.headers.get('access-control-allow-headers'), /Content-Type/i);
});

test('adaptador + servidor real: la opinión llega al consenso con el formato correcto', { skip: !hasPython }, async () => {
  const cs = trendCandles(500, { drift: 0.0005, noise: 0.012, seed: 9 });
  const remote = Models.remoteModel({ id: 'ejemplo', name: 'Ejemplo', url, version: '0.1' });
  const health = await remote.health();
  assert.equal(health.ok, true);

  const reg = Models.createRegistry();
  reg.register(Models.rulesModel);
  reg.register(remote);
  const a = await Models.analyze(reg, { symbol: 'BTCUSDT', interval: '1h', candles: cs, cfg: {}, cache: new Map() });
  const op = a.models.find((m) => m.id === 'ejemplo');
  assert.equal(op.status, 'ok', op.error);
  assert.ok(op.score >= -100 && op.score <= 100);
  assert.ok(op.confidence >= 0.2 && op.confidence <= 0.9);
  assert.ok(op.reasons.length >= 1);
  assert.equal(a.ensemble.total, 2);
  // La opinión remota es reproducible: mismas features, misma respuesta.
  const again = await Models.analyze(reg, { symbol: 'BTCUSDT', interval: '1h', candles: cs, cfg: {} });
  assert.equal(again.models.find((m) => m.id === 'ejemplo').score, op.score);
});

test('servidor de ejemplo: rechaza versiones de contrato o de features distintas (HTTP 400)', { skip: !hasPython }, async () => {
  const post = (body) => fetch(`${url}/predict`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const ok = { contract: 1, featuresVersion: Features.VERSION, featureNames: Features.NAMES, features: new Array(Features.NAMES.length).fill(0), candles: [] };
  assert.equal((await post(ok)).status, 200);
  assert.equal((await post({ ...ok, contract: 99 })).status, 400);
  assert.equal((await post({ ...ok, featuresVersion: 99 })).status, 400);
  assert.equal((await post({ contract: 1 })).status, 400);
  const bad = await fetch(`${url}/predict`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'no es json' });
  assert.equal(bad.status, 400);
});

test('servidor de ejemplo: con --intervals declara en /health las temporalidades del modelo', { skip: !hasPython }, async () => {
  const p2 = port + 1;
  const second = spawn('python3', [path.join(__dirname, '..', 'models', 'example_server.py'), '--port', String(p2), '--intervals', '1h, 1d'], { stdio: 'ignore' });
  try {
    let body;
    for (let i = 0; i < 50 && !body; i++) {
      try {
        body = await (await fetch(`http://127.0.0.1:${p2}/health`)).json();
      } catch (_) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.deepEqual(body.intervals, ['1h', '1d']);
    // Sin la opción, el modelo no restringe temporalidades.
    assert.equal((await (await fetch(`${url}/health`)).json()).intervals, undefined);
  } finally {
    second.kill();
  }
});

test('servidor de ejemplo: parar', { skip: !hasPython }, () => {
  if (child) child.kill();
});
