/*
 * Datos de mercado.
 *
 *  - Real: API pública de Binance (sin clave). Se prueban varios servidores
 *    por si uno está bloqueado en tu país o red.
 *  - Demo: precios SIMULADOS para probar la app sin conexión. Nunca son datos
 *    reales y la interfaz lo indica siempre.
 *
 * Una vela es { time (segundos UTC), open, high, low, close, volume, closed }.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MarketData = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const HOSTS = [
    'https://data-api.binance.vision', // espejo solo de datos públicos
    'https://api.binance.com',
    'https://api.binance.us',
  ];
  const INTERVAL_SEC = { '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
  const SYMBOL_RE = /^[A-Z0-9]{5,20}$/;

  let preferredHost = 0;

  /** Convierte la respuesta de /api/v3/klines en velas. */
  function parseKlines(rows, now = Date.now()) {
    return rows.map((r) => ({
      time: Math.floor(r[0] / 1000),
      open: +r[1],
      high: +r[2],
      low: +r[3],
      close: +r[4],
      volume: +r[5],
      closed: r[6] < now,
    }));
  }

  /** Une velas nuevas con las que ya tenemos (reemplaza la que sigue abierta). */
  function mergeCandles(existing, incoming) {
    if (!existing.length) return incoming.slice();
    const out = existing.slice();
    for (const c of incoming) {
      const last = out[out.length - 1];
      if (c.time === last.time) out[out.length - 1] = c;
      else if (c.time > last.time) out.push(c);
      else {
        const idx = out.findIndex((x) => x.time === c.time);
        if (idx >= 0) out[idx] = c;
      }
    }
    return out;
  }

  async function fetchJson(url, timeoutMs, fetchImpl) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(url, ctrl ? { signal: ctrl.signal } : undefined);
      if (!res.ok) {
        let msg = '';
        try {
          msg = (await res.json()).msg || '';
        } catch (_) {
          /* sin cuerpo JSON */
        }
        const err = new Error(msg || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Descarga velas reales. Prueba los servidores en orden y recuerda el que funcionó.
   * Un par inexistente (HTTP 400) no se reintenta en otros servidores.
   */
  async function fetchKlines(symbol, interval, limit, opts = {}) {
    if (!SYMBOL_RE.test(symbol)) throw Object.assign(new Error('Símbolo no válido'), { code: 'bad-symbol' });
    if (!INTERVAL_SEC[interval]) throw new Error('Intervalo no válido');
    const fetchImpl = opts.fetch || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    if (!fetchImpl) throw new Error('fetch no disponible');
    const errors = [];
    for (let k = 0; k < HOSTS.length; k++) {
      const idx = (preferredHost + k) % HOSTS.length;
      const end = Number.isFinite(opts.endTime) ? `&endTime=${Math.floor(opts.endTime)}` : '';
      const url = `${HOSTS[idx]}/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}${end}`;
      try {
        const rows = await fetchJson(url, opts.timeoutMs || 8000, fetchImpl);
        preferredHost = idx;
        return parseKlines(rows, opts.now || Date.now());
      } catch (e) {
        if (e.status === 400) throw Object.assign(new Error('Par no encontrado en Binance'), { code: 'bad-symbol' });
        errors.push(`${HOSTS[idx].replace('https://', '')}: ${e.name === 'AbortError' ? 'tiempo agotado' : e.message}`);
      }
    }
    throw Object.assign(new Error('No se pudo conectar con Binance'), { code: 'network', details: errors });
  }

  /**
   * Historial largo: encadena peticiones hacia atrás (Binance da como máximo 1000 velas por
   * llamada). Devuelve las `total` velas más recientes, en orden y sin duplicados.
   */
  async function fetchHistory(symbol, interval, total, opts = {}) {
    let out = [];
    let endTime = opts.endTime;
    while (out.length < total) {
      const want = Math.min(1000, total - out.length);
      const batch = await fetchKlines(symbol, interval, want, { ...opts, endTime });
      if (!batch.length) break;
      out = batch.concat(out);
      endTime = batch[0].time * 1000 - 1;
      if (opts.onProgress) opts.onProgress(out.length, total);
      if (batch.length < want) break; // no hay más historial
    }
    return out.slice(-total);
  }

  // ───────────────────────── Modo demo (precios simulados) ─────────────────────────

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hashString(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  const DEMO_BASE = {
    BTCUSDT: 90000,
    ETHUSDT: 3200,
    SOLUSDT: 150,
    BNBUSDT: 620,
    XRPUSDT: 2.2,
    ADAUSDT: 0.75,
    DOGEUSDT: 0.18,
    LINKUSDT: 18,
  };

  function gauss(rng) {
    let u = 0;
    while (u === 0) u = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
  }

  /** Genera velas sintéticas con tramos alcistas, bajistas y laterales. */
  class DemoSeries {
    constructor(symbol, interval, count, nowMs) {
      this.sec = INTERVAL_SEC[interval];
      this.rng = mulberry32(hashString(symbol + interval));
      this.sigma = 0.03 * Math.sqrt(this.sec / 86400); // volatilidad por vela (~3% diario)
      this.price = DEMO_BASE[symbol] || 10 + (hashString(symbol) % 900);
      this.baseVol = 100 + (hashString(symbol) % 900);
      this.regime = 0;
      this.regimeLeft = 0;
      const currentOpen = Math.floor(nowMs / 1000 / this.sec) * this.sec;
      this.candles = [];
      for (let k = count - 1; k >= 0; k--) this.candles.push(this.next(currentOpen - k * this.sec, true));
      this.forming = this.candles[this.candles.length - 1];
      this.forming.closed = false;
    }

    next(time, closed) {
      const { rng, sigma } = this;
      if (this.regimeLeft <= 0) {
        const r = rng();
        this.regime = r < 0.4 ? 1 : r < 0.7 ? -1 : 0;
        this.regimeLeft = 60 + Math.floor(rng() * 140);
      }
      this.regimeLeft--;
      const drift = this.regime * 0.14 * sigma;
      const z = gauss(rng);
      const open = this.price;
      const close = open * Math.exp(drift + sigma * z);
      const high = Math.max(open, close) * (1 + Math.abs(gauss(rng)) * sigma * 0.45);
      const low = Math.min(open, close) * (1 - Math.abs(gauss(rng)) * sigma * 0.45);
      const volume = this.baseVol * (0.6 + Math.abs(z) * 0.9) * Math.exp(gauss(rng) * 0.25);
      this.price = close;
      return { time, open, high, low, close, volume, closed };
    }

    /** Avanza el reloj: cierra la vela en curso y abre las nuevas; mueve un poco la última. */
    advance(nowMs) {
      const currentOpen = Math.floor(nowMs / 1000 / this.sec) * this.sec;
      let last = this.candles[this.candles.length - 1];
      while (last.time < currentOpen) {
        last.closed = true;
        last = this.next(last.time + this.sec, true);
        this.candles.push(last);
        last.closed = false;
      }
      // Pequeño movimiento dentro de la vela abierta.
      const tick = last.close * (1 + gauss(this.rng) * this.sigma * 0.08);
      last.close = tick;
      last.high = Math.max(last.high, tick);
      last.low = Math.min(last.low, tick);
      this.price = tick;
    }
  }

  const demoStore = new Map();

  function demoKlines(symbol, interval, limit, nowMs = Date.now()) {
    const key = `${symbol}:${interval}`;
    let series = demoStore.get(key);
    if (!series) {
      series = new DemoSeries(symbol, interval, Math.max(limit, 1000), nowMs);
      demoStore.set(key, series);
    } else {
      series.advance(nowMs);
    }
    return series.candles.slice(-limit).map((c) => ({ ...c }));
  }

  function resetDemo() {
    demoStore.clear();
  }

  return {
    HOSTS,
    INTERVAL_SEC,
    SYMBOL_RE,
    parseKlines,
    mergeCandles,
    fetchKlines,
    fetchHistory,
    demoKlines,
    resetDemo,
    DemoSeries,
  };
});
