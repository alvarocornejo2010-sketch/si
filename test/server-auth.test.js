const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/index.js');
const { createAuth, MAX_FAILS_PER_IP, FAIL_WINDOW_SEC } = require('../server/auth.js');
const { parseConfig } = require('../server/config.js');
const { regimeSeries, nowAt, scriptedSource, testConfig } = require('./server-helpers.js');

const PASSWORD = 'clave-de-prueba-1234';
const END = Date.UTC(2026, 10, 26, 12) / 1000;
const series = regimeSeries(1300, END, { seed: 13 });

async function boot(env = {}) {
  let clock = nowAt(series, 1130);
  const config = testConfig({ SYMBOLS: 'AAAUSDT', APP_PASSWORD: PASSWORD, ...env });
  const app = createApp(config, { source: scriptedSource({ AAAUSDT: series }), now: () => clock, log: () => {} });
  await app.start();
  await app.watcher.chain;
  const base = `http://127.0.0.1:${app.address().port}`;
  const post = (path, body, headers = {}) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const login = async (password = PASSWORD, headers = {}) => {
    const r = await post('/api/login', { password }, headers);
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    return { r, cookie };
  };
  return { app, base, post, login, advance: (sec) => (clock += sec * 1000), get: (p, headers = {}) => fetch(base + p, { headers }) };
}

test('sin contraseña configurada todo sigue abierto', async () => {
  const s = await boot({ APP_PASSWORD: '' });
  try {
    assert.equal((await s.get('/api/state')).status, 200);
    assert.equal((await s.get('/')).headers.get('content-type').startsWith('text/html'), true);
    assert.equal((await s.get('/health').then((r) => r.json())).symbols, 1);
    assert.equal((await s.get('/api/state').then((r) => r.json())).auth, false);
  } finally {
    await s.app.stop();
  }
});

test('con contraseña: la portada es la pantalla de acceso y la API y los archivos se rechazan', async () => {
  const s = await boot();
  try {
    const home = await s.get('/');
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /Introduce la contraseña/);
    assert.doesNotMatch(html, /app\.js/); // no carga la aplicación
    for (const p of ['/api/state', '/api/signals', '/api/alerts', '/api/candles?symbol=AAAUSDT&interval=1h', '/js/app.js', '/css/style.css', '/api/nada']) {
      const r = await s.get(p);
      assert.equal(r.status, 401, p);
      assert.deepEqual(await r.json(), { error: 'Hace falta iniciar sesión' });
    }
    // /health sigue accesible (Render y el vigilante externo) pero sin detalles
    assert.deepEqual(await s.get('/health').then((r) => r.json()), { ok: true });
  } finally {
    await s.app.stop();
  }
});

test('contraseña incorrecta o mal formada: 401 y sin cookie', async () => {
  const s = await boot();
  try {
    for (const body of [{ password: 'otra-cosa-larga-123' }, { password: '' }, { password: 123 }, {}]) {
      const r = await s.post('/api/login', body);
      assert.equal(r.status, 401);
      assert.equal(r.headers.get('set-cookie'), null);
    }
  } finally {
    await s.app.stop();
  }
});

test('contraseña correcta: cookie HttpOnly firmada que abre la web y la API', async () => {
  const s = await boot();
  try {
    const { r, cookie } = await s.login();
    assert.equal(r.status, 200);
    const setCookie = r.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Max-Age=2592000/);
    assert.doesNotMatch(setCookie, new RegExp(PASSWORD)); // la cookie no contiene la contraseña
    assert.equal((await s.get('/api/state', { Cookie: cookie })).status, 200);
    const st = await s.get('/api/state', { Cookie: cookie }).then((r2) => r2.json());
    assert.equal(st.auth, true);
    assert.equal(JSON.stringify(st).includes(PASSWORD), false);
    const home = await s.get('/', { Cookie: cookie }).then((r2) => r2.text());
    assert.match(home, /app\.js/);
    assert.equal((await s.get('/health', { Cookie: cookie }).then((r2) => r2.json())).symbols, 1);
  } finally {
    await s.app.stop();
  }
});

test('la cookie caduca, no vale manipulada ni con otra contraseña', async () => {
  const s = await boot({ SESSION_DAYS: '1' });
  try {
    const { cookie } = await s.login();
    assert.equal((await s.get('/api/state', { Cookie: cookie })).status, 200);
    // manipulada: se cambia la caducidad conservando la firma
    const [name, value] = cookie.split('=');
    const [exp, sig] = value.split('.');
    assert.equal((await s.get('/api/state', { Cookie: `${name}=${Number(exp) + 99999}.${sig}` })).status, 401);
    assert.equal((await s.get('/api/state', { Cookie: `${name}=${exp}.${'0'.repeat(64)}` })).status, 401);
    assert.equal((await s.get('/api/state', { Cookie: `${name}=basura` })).status, 401);
    // caduca al pasar un día
    s.advance(86400 + 1);
    assert.equal((await s.get('/api/state', { Cookie: cookie })).status, 401);
  } finally {
    await s.app.stop();
  }
  // con otra contraseña (o secreto) la misma cookie no sirve
  const a = createAuth({ password: PASSWORD, sessionDays: 1 });
  const b = createAuth({ password: 'otra-clave-distinta-99', sessionDays: 1 });
  const c = createAuth({ password: PASSWORD, sessionDays: 1, secret: 'x' });
  const req = { headers: {}, socket: { remoteAddress: '1.1.1.1' } };
  const cookie = a.login(req, PASSWORD).setCookie.split(';')[0];
  const withCookie = { headers: { cookie }, socket: req.socket };
  assert.equal(a.isAuthed(withCookie), true);
  assert.equal(b.isAuthed(withCookie), false);
  assert.equal(c.isAuthed(withCookie), false);
});

test('freno a los intentos: tras 5 fallos desde una dirección, 429; se libera con el tiempo; otras direcciones no se ven afectadas', async () => {
  const s = await boot({ TRUST_PROXY: '1' });
  try {
    const ipA = { 'X-Forwarded-For': 'evil, 9.9.9.9' };
    for (let i = 0; i < MAX_FAILS_PER_IP; i++) assert.equal((await s.post('/api/login', { password: 'mala-contraseña-' + i }, ipA)).status, 401);
    const blocked = await s.post('/api/login', { password: PASSWORD }, ipA); // aunque ahora sea la correcta
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal(blocked.headers.get('set-cookie'), null);
    // otra dirección entra sin problema
    assert.equal((await s.post('/api/login', { password: PASSWORD }, { 'X-Forwarded-For': 'evil, 8.8.8.8' })).status, 200);
    // se usa la última dirección del encabezado: cambiar la primera no evade el freno
    assert.equal((await s.post('/api/login', { password: PASSWORD }, { 'X-Forwarded-For': 'otra-falsa, 9.9.9.9' })).status, 429);
    s.advance(FAIL_WINDOW_SEC + 1);
    assert.equal((await s.post('/api/login', { password: PASSWORD }, ipA)).status, 200);
  } finally {
    await s.app.stop();
  }
});

test('un acierto borra los fallos previos de esa dirección', async () => {
  const s = await boot();
  try {
    for (let i = 0; i < MAX_FAILS_PER_IP - 1; i++) await s.post('/api/login', { password: 'mala-contraseña-' + i });
    assert.equal((await s.post('/api/login', { password: PASSWORD })).status, 200);
    for (let i = 0; i < MAX_FAILS_PER_IP - 1; i++) assert.equal((await s.post('/api/login', { password: 'mala-contraseña-' + i })).status, 401);
  } finally {
    await s.app.stop();
  }
});

test('salir borra la cookie; el cuerpo del acceso debe ser JSON pequeño y válido', async () => {
  const s = await boot();
  try {
    const out = await s.post('/api/logout', {});
    assert.equal(out.status, 200);
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await s.post('/api/login', 'password=x', { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal((await s.post('/api/login', '{no es json')).status, 400);
    const big = await s.post('/api/login', JSON.stringify({ password: 'x'.repeat(5000) })).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
    // el servidor sigue vivo tras el cuerpo grande
    assert.equal((await s.get('/health')).status, 200);
  } finally {
    await s.app.stop();
  }
});

test('tras el proxy de Render la cookie lleva Secure; en local no', async () => {
  const s = await boot({ TRUST_PROXY: '1' });
  try {
    const proxied = await s.login(PASSWORD, { 'X-Forwarded-Proto': 'https' });
    assert.match(proxied.r.headers.get('set-cookie'), /; Secure/);
    const local = await s.login(PASSWORD);
    assert.doesNotMatch(local.r.headers.get('set-cookie'), /Secure/);
  } finally {
    await s.app.stop();
  }
  // sin confiar en el proxy, un encabezado falso no cambia nada
  const s2 = await boot({ TRUST_PROXY: '0' });
  try {
    const r = await s2.login(PASSWORD, { 'X-Forwarded-Proto': 'https' });
    assert.doesNotMatch(r.r.headers.get('set-cookie'), /Secure/);
  } finally {
    await s2.app.stop();
  }
});

test('configuración: la contraseña corta se rechaza y nunca aparece en la parte pública', () => {
  assert.throws(() => parseConfig({ APP_PASSWORD: 'corta' }), /APP_PASSWORD debe tener al menos 10/);
  assert.throws(() => parseConfig({ SESSION_DAYS: '0' }), /SESSION_DAYS/);
  const cfg = parseConfig({ APP_PASSWORD: PASSWORD });
  assert.equal(cfg.auth.password, PASSWORD);
  assert.equal(cfg.auth.sessionDays, 30);
  assert.equal(parseConfig({}).auth, null);
  const { publicConfig } = require('../server/config.js');
  assert.equal(JSON.stringify(publicConfig(cfg)).includes(PASSWORD), false);
  assert.equal(publicConfig(cfg).auth, true);
});
