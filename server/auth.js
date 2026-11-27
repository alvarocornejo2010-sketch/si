// Contraseña de acceso a la web y a la API.
//
// Una sola contraseña compartida, definida en la variable de entorno APP_PASSWORD (nunca en el repositorio ni
// en el chat). Tras entrar, el navegador recibe una cookie firmada que no necesita guardarse en el servidor:
// sobrevive a que el servicio gratuito se duerma y despierte, y cambiar la contraseña cierra todas las sesiones.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const COOKIE = 'radar_session';
const FAIL_WINDOW_SEC = 15 * 60;
const MAX_FAILS_PER_IP = 5;
const MAX_FAILS_TOTAL = 40;
const MAX_TRACKED_IPS = 2000;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

/** Lee una cookie por nombre de la cabecera Cookie. */
function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/**
 * @param {{password:string, sessionDays:number, secret?:string}|null} cfg  null = sin contraseña
 * @param {{now?:()=>number, trustProxy?:boolean}} deps
 */
function createAuth(cfg, { now = Date.now, trustProxy = false } = {}) {
  const enabled = !!(cfg && cfg.password);
  const loginPage = () => fs.readFileSync(path.join(__dirname, 'login.html'));
  const nowSec = () => Math.floor(now() / 1000);
  // La clave de firma depende de la contraseña: si se cambia, las cookies anteriores dejan de valer.
  const key = enabled ? sha256(`radar-session|${cfg.password}|${cfg.secret || ''}`) : null;
  const sign = (expires) => crypto.createHmac('sha256', key).update(`v1.${expires}`).digest('hex');

  const failsByIp = new Map(); // ip -> [instantes en segundos]
  let failsAll = [];

  const recent = (list, t) => list.filter((x) => t - x < FAIL_WINDOW_SEC);

  /** Dirección del cliente. Detrás del proxy de Render se usa la última del encabezado (la que añade el proxy). */
  function clientIp(req) {
    if (trustProxy) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (xff.length) return xff[xff.length - 1];
    }
    return (req.socket && req.socket.remoteAddress) || 'desconocida';
  }

  const isSecure = (req) => !!(req.socket && req.socket.encrypted) || (trustProxy && req.headers['x-forwarded-proto'] === 'https');

  function cookieFor(req, value, maxAge) {
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isSecure(req) ? '; Secure' : ''}`;
  }

  return {
    enabled,

    /** ¿La petición trae una sesión válida? Sin contraseña configurada, todo el mundo está dentro. */
    isAuthed(req) {
      if (!enabled) return true;
      const token = readCookie(req.headers.cookie, COOKIE);
      if (!token) return false;
      const m = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(token);
      if (!m) return false;
      const expires = Number(m[1]);
      if (expires <= nowSec()) return false;
      return crypto.timingSafeEqual(Buffer.from(m[2], 'hex'), Buffer.from(sign(expires), 'hex'));
    },

    /** Intenta entrar. Devuelve { ok, status, error?, retryAfter?, setCookie? }. */
    login(req, password) {
      if (!enabled) return { ok: true, status: 200 };
      const t = nowSec();
      const ip = clientIp(req);
      const mine = recent(failsByIp.get(ip) || [], t);
      failsAll = recent(failsAll, t);
      if (mine.length >= MAX_FAILS_PER_IP || failsAll.length >= MAX_FAILS_TOTAL) {
        const oldest = mine.length >= MAX_FAILS_PER_IP ? mine[0] : failsAll[0];
        return { ok: false, status: 429, error: 'Demasiados intentos. Espera unos minutos y vuelve a probar.', retryAfter: Math.max(1, FAIL_WINDOW_SEC - (t - oldest)) };
      }
      if (typeof password !== 'string' || !safeEqual(password, cfg.password)) {
        mine.push(t);
        failsByIp.set(ip, mine);
        failsAll.push(t);
        if (failsByIp.size > MAX_TRACKED_IPS) {
          for (const [k, v] of failsByIp) if (!recent(v, t).length) failsByIp.delete(k);
          if (failsByIp.size > MAX_TRACKED_IPS) failsByIp.clear();
        }
        return { ok: false, status: 401, error: 'Contraseña incorrecta' };
      }
      failsByIp.delete(ip);
      const maxAge = Math.round(cfg.sessionDays * 86400);
      const expires = t + maxAge;
      return { ok: true, status: 200, setCookie: cookieFor(req, `${expires}.${sign(expires)}`, maxAge) };
    },

    logoutCookie: (req) => cookieFor(req, '', 0),
    loginPage,
  };
}

module.exports = { createAuth, readCookie, COOKIE, MAX_FAILS_PER_IP, FAIL_WINDOW_SEC };
