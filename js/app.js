/* Radar de trading — interfaz y orquestación. */
(function () {
  'use strict';

  const { Strategy, MarketData, ChartView, Models } = window;

  // ───────────────────────── Constantes ─────────────────────────

  const REFRESH_MS = 30000;
  const CANDLES_FULL = 1000;
  const CANDLES_MAX = 1200;
  const MAX_SYMBOLS = 20;
  const MAX_LOG = 50;
  const STORE_KEY = 'radar-trading:v1';
  const LOG_KEY = 'radar-trading:log:v1';
  const ACCOUNT_KEY = 'radar-trading:account:v1';

  const TF_LABEL = { '15m': '15 min', '1h': '1 h', '4h': '4 h', '1d': '1 día' };
  const WORD = { ENTRAR: 'Entrar', ESPERAR: 'Esperar', EVITAR: 'Evitar' };
  const POPULAR = [
    'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'ADAUSDT', 'DOGEUSDT', 'LINKUSDT',
    'AVAXUSDT', 'LTCUSDT', 'DOTUSDT', 'TRXUSDT', 'NEARUSDT', 'ATOMUSDT',
  ];
  const DEFAULT_SETTINGS = {
    symbols: POPULAR.slice(0, 8),
    interval: '1h',
    demo: false,
    capital: 1000,
    riskPct: 1,
    params: { enterScore: 45, atrStop: 1.5, atrTarget: 3 },
    alerts: { enabled: false, sound: true, avoid: true },
    view: { ma: true, bb: false },
    models: { rules: { enabled: true, weight: 1 }, remote: [], local: {} },
    selected: 'BTCUSDT',
  };

  const ICON = {
    ENTRAR: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3l6 10H2z"/></svg>',
    ESPERAR: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3h3v10H4zM9 3h3v10H9z"/></svg>',
    EVITAR: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13L2 3h12z"/></svg>',
  };
  const FACTOR_ICON = {
    bull: '<svg class="factor__icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10.5l4 4 8-9"/></svg>',
    bear: '<svg class="factor__icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15"/></svg>',
    warn: '<svg class="factor__icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v7M10 15.5v.01"/></svg>',
    neutral: '<svg class="factor__icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M5 10h10"/></svg>',
  };

  // ───────────────────────── Utilidades ─────────────────────────

  const $ = (id) => document.getElementById(id);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const nfCache = new Map();
  function nf(min, max) {
    const k = `${min}-${max}`;
    if (!nfCache.has(k)) nfCache.set(k, new Intl.NumberFormat(undefined, { minimumFractionDigits: min, maximumFractionDigits: max }));
    return nfCache.get(k);
  }
  function fmtPrice(p) {
    if (!Number.isFinite(p)) return '–';
    const d = p >= 100 ? 2 : p >= 1 ? 3 : p >= 0.1 ? 4 : 5;
    return nf(d, d).format(p);
  }
  const fmtNum = (v, d = 2) => (Number.isFinite(v) ? nf(d, d).format(v) : '–');
  const fmtPct = (v, d = 1) => (Number.isFinite(v) ? `${v > 0 ? '+' : v < 0 ? '−' : ''}${nf(d, d).format(Math.abs(v))} %` : '–');
  const fmtSigned = (v) => (v > 0 ? `+${v}` : v < 0 ? `−${Math.abs(v)}` : '0');
  function fmtQty(q) {
    const d = q >= 100 ? 2 : q >= 1 ? 4 : 6;
    return nf(0, d).format(q);
  }
  const timeFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const fmtTime = (ms) => timeFmt.format(new Date(ms));

  function ago(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return `hace ${s} s`;
    if (s < 3600) return `hace ${Math.round(s / 60)} min`;
    if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
    return `hace ${Math.round(s / 86400)} d`;
  }

  function pretty(sym) {
    const m = /^(.+?)(USDT|USDC|FDUSD|BUSD|EUR|BTC|ETH|BNB|USD)$/.exec(sym);
    return m ? `${m[1]}/${m[2]}` : sym;
  }
  const baseOf = (sym) => (pretty(sym).split('/')[0] || sym);
  const quoteOf = (sym) => (pretty(sym).split('/')[1] || '');

  const store = {
    get(key) {
      try {
        return JSON.parse(localStorage.getItem(key));
      } catch (_) {
        return null;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch (_) {
        /* sin almacenamiento: la app sigue funcionando */
      }
    },
  };

  // ───────────────────────── Ajustes ─────────────────────────

  function num(v, lo, hi, fallback) {
    const n = Number(v);
    return Number.isFinite(n) ? clamp(n, lo, hi) : fallback;
  }

  const MODEL_ID_RE = /^[a-z0-9-]{1,40}$/;
  function sanitizeModels(saved) {
    const m = saved && typeof saved === 'object' ? saved : {};
    const rules = m.rules || {};
    const remote = (Array.isArray(m.remote) ? m.remote : [])
      .filter((r) => r && MODEL_ID_RE.test(r.id) && /^https?:\/\//i.test(r.url || ''))
      .slice(0, 8)
      .map((r) => ({
        id: r.id,
        name: String(r.name || r.id).slice(0, 40),
        url: String(r.url).slice(0, 300),
        version: String(r.version || 'remoto').slice(0, 20),
        intervals: Models.normalizeIntervals(r.intervals),
        weight: num(r.weight, 0, 5, 1),
        enabled: r.enabled !== false,
      }));
    const local = {};
    for (const [id, v] of Object.entries(m.local && typeof m.local === 'object' ? m.local : {})) {
      if (MODEL_ID_RE.test(id) && v && typeof v === 'object') local[id] = { enabled: v.enabled !== false, weight: num(v.weight, 0, 5, 1) };
    }
    return { rules: { enabled: rules.enabled !== false, weight: num(rules.weight, 0, 5, 1) }, remote, local };
  }

  function loadSettings() {
    const saved = store.get(STORE_KEY) || {};
    const d = DEFAULT_SETTINGS;
    const s = {
      symbols: Array.isArray(saved.symbols) ? saved.symbols.filter((x) => MarketData.SYMBOL_RE.test(x)) : d.symbols.slice(),
      interval: MarketData.INTERVAL_SEC[saved.interval] ? saved.interval : d.interval,
      demo: !!saved.demo,
      capital: num(saved.capital, 1, 1e9, d.capital),
      riskPct: num(saved.riskPct, 0.1, 10, d.riskPct),
      params: {
        enterScore: num(saved.params && saved.params.enterScore, 20, 90, d.params.enterScore),
        atrStop: num(saved.params && saved.params.atrStop, 0.5, 5, d.params.atrStop),
        atrTarget: num(saved.params && saved.params.atrTarget, 1, 10, d.params.atrTarget),
      },
      alerts: { ...d.alerts, ...(saved.alerts || {}) },
      view: { ...d.view, ...(saved.view || {}) },
      models: sanitizeModels(saved.models),
      selected: typeof saved.selected === 'string' ? saved.selected : d.selected,
    };
    s.symbols = [...new Set(s.symbols)].slice(0, MAX_SYMBOLS);
    if (!s.symbols.length) s.symbols = d.symbols.slice();
    if (!s.symbols.includes(s.selected)) s.selected = s.symbols[0];
    return s;
  }

  const settings = loadSettings();
  const saveSettings = () => store.set(STORE_KEY, settings);

  // Posiciones que la persona anota a mano. Se guardan solo en este navegador.
  const account = Account.sanitize(store.get(ACCOUNT_KEY));
  const saveAccount = () => store.set(ACCOUNT_KEY, account);

  /** Parámetros de estrategia a partir de los ajustes. */
  const cfg = () => {
    // En modo servidor mandan los umbrales del servidor: son los que produjeron las señales que se muestran.
    if (state.source === 'server' && state.server && state.server.config) {
      const c = state.server.config;
      return { enterScore: c.enterScore, atrStop: c.atrStop, atrTarget: c.atrTarget, riskPct: settings.riskPct };
    }
    return {
      enterScore: settings.params.enterScore,
      atrStop: settings.params.atrStop,
      atrTarget: settings.params.atrTarget,
      riskPct: settings.riskPct,
    };
  };

  // ───────────────────────── Modelos ─────────────────────────

  const registry = Models.createRegistry();
  const predictionCache = new Map(); // opiniones de modelos remotos por vela cerrada

  const customModels = []; // modelos locales registrados desde js/local-models.js

  function buildRegistry() {
    registry.clear();
    registry.register(Models.rulesModel, { weight: settings.models.rules.weight, enabled: settings.models.rules.enabled });
    for (const m of customModels) {
      const st = settings.models.local[m.id] || { enabled: true, weight: m.defaultWeight ?? 1 };
      registry.register(m, { weight: st.weight, enabled: st.enabled });
    }
    for (const r of settings.models.remote) {
      try {
        registry.register(Models.remoteModel({ id: r.id, name: r.name, url: r.url, version: r.version, intervals: r.intervals }), { weight: r.weight, enabled: r.enabled });
      } catch (_) {
        /* dirección inválida guardada: se ignora */
      }
    }
  }
  buildRegistry();

  const hasRemoteActive = () => registry.list().some((e) => e.enabled && e.weight > 0 && e.model.kind === 'remote');
  const isServer = () => state.source === 'server';
  const isDemo = () => (isServer() ? !!(state.server && state.server.demo) : settings.demo);
  const remoteInvolved = (a) => (isServer() ? !!(a.models && a.models.some((m) => m.kind === 'remote' && m.status === 'ok')) : hasRemoteActive());
  /** Precio actual de un par: el del servidor (modo servidor) o el de la última vela descargada. */
  const priceOf = (sym) => {
    const l = state.live[sym];
    if (l && l.price != null) return l.price;
    const cs = state.candles[sym];
    return cs && cs.length ? cs[cs.length - 1].close : null;
  };

  // ───────────────────────── Estado ─────────────────────────

  const state = {
    candles: {}, // símbolo -> velas
    analysis: {}, // símbolo -> análisis
    errors: {}, // símbolo -> mensaje
    alertState: {}, // símbolo -> estado para detectar cambios
    log: store.get(LOG_KEY) || [],
    selected: settings.selected,
    lastOk: 0,
    nextAt: 0,
    analysisSeq: 0,
    source: 'local', // 'local' (el navegador calcula) o 'server' (la web es una vista del servidor)
    server: null, // { config, lastCycle, demo }
    live: {}, // símbolo -> { price, change24 } (modo servidor)
    lastAlertId: 0,
    refreshing: false,
    generation: 0,
    connection: { state: 'idle', details: [] },
    backtest: null,
    unread: 0,
    flash: new Set(),
    posStatus: {}, // id de posición -> estado de la comprobación anterior (para avisar solo de cambios)
    posSignal: {}, // símbolo -> situación de la señal en la comprobación anterior
    planSize: null, // última operación sugerida en el plan (para anotarla como posición)
  };

  // ───────────────────────── Datos ─────────────────────────

  async function loadSymbol(sym, full, generation) {
    const interval = settings.interval;
    if (settings.demo) {
      return MarketData.demoKlines(sym, interval, CANDLES_FULL);
    }
    const have = state.candles[sym];
    const needFull = full || !have || !have.length;
    const fresh = await MarketData.fetchKlines(sym, interval, needFull ? CANDLES_FULL : 5);
    if (generation !== state.generation) return null;
    if (needFull) return fresh;
    return MarketData.mergeCandles(have, fresh).slice(-CANDLES_MAX);
  }

  async function refresh({ full = false } = {}) {
    if (isServer()) return refreshFromServer();
    if (state.refreshing) return;
    state.refreshing = true;
    const generation = state.generation;
    renderStatus();

    const symbols = settings.symbols.slice();
    const results = await Promise.allSettled(symbols.map((s) => loadSymbol(s, full, generation)));
    // Si el usuario cambió de temporalidad, de modo o de pares mientras se descargaba, este
    // resultado es obsoleto: se descarta sin tocar el estado de la descarga nueva.
    if (generation !== state.generation) return;
    state.refreshing = false;

    let okCount = 0;
    const netErrors = [];
    results.forEach((r, i) => {
      const sym = symbols[i];
      if (r.status === 'fulfilled' && r.value) {
        okCount++;
        state.candles[sym] = r.value;
        delete state.errors[sym];
      } else if (r.status === 'rejected') {
        const e = r.reason || {};
        if (e.code === 'bad-symbol') state.errors[sym] = { msg: 'Par no encontrado en Binance.', removable: true };
        else {
          netErrors.push(e);
          if (!state.candles[sym]) state.errors[sym] = { msg: 'Sin datos todavía.', removable: false };
        }
      }
    });

    const networkDown = !settings.demo && okCount === 0 && netErrors.length > 0;
    if (networkDown) {
      state.connection = { state: 'error', details: (netErrors[0] && netErrors[0].details) || [] };
    } else {
      state.connection = { state: settings.demo ? 'demo' : 'live', details: [] };
      if (okCount > 0) state.lastOk = Date.now();
    }

    state.nextAt = Date.now() + REFRESH_MS;
    renderAll(); // primero lo que ya se sabe; el análisis (con modelos remotos) puede tardar
    await analyzeAll({ withAlerts: true, generation });
    renderAll();
  }

  /**
   * Analiza todos los pares con los modelos activos. Es asíncrono porque un modelo puede ser
   * remoto. Solo se aplica el resultado de la llamada más reciente.
   */
  async function analyzeAll({ withAlerts, generation }) {
    const seq = ++state.analysisSeq;
    const symbols = settings.symbols.filter((sym) => state.candles[sym]);
    const results = await Promise.all(
      symbols.map((sym) =>
        Models.analyze(registry, { symbol: sym, interval: settings.interval, candles: state.candles[sym], cfg: cfg(), cache: predictionCache })
      )
    );
    if (seq !== state.analysisSeq || (generation !== undefined && generation !== state.generation)) return;
    results.forEach((a, k) => {
      const sym = symbols[k];
      const prevSignal = state.analysis[sym] && state.analysis[sym].signal;
      state.analysis[sym] = a;
      if (a.insufficient || a.noModels) return;
      const prev = state.alertState[sym] || null;
      const { state: next, event } = Strategy.transition(prev, a, cfg());
      state.alertState[sym] = next;
      if (prevSignal && prevSignal !== a.signal) state.flash.add(sym);
      if (withAlerts && event) {
        if (event === 'avoid' && !settings.alerts.avoid) return;
        fireAlert(sym, event, a);
      }
    });
  }

  /** Recalcula con otros parámetros o modelos sin lanzar avisos (solo fija la nueva referencia). */
  async function reanalyzeSilently() {
    if (isServer()) return; // en modo servidor el análisis lo hace el servidor
    state.alertState = {};
    state.backtest = null;
    await analyzeAll({ withAlerts: false, generation: state.generation });
    renderAll();
  }

  // ───────────────────────── Modo servidor ─────────────────────────
  // Si la web la sirve el servidor de Radar de trading, no calcula nada: muestra lo que el servidor
  // ha analizado al cierre de cada vela y los avisos que ha generado.

  async function getJson(path, timeoutMs = 8000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(path, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) {
        let msg = `El servidor respondió ${res.status}`;
        try {
          const b = await res.json();
          if (b && b.error) msg = b.error;
        } catch (_) {
          /* sin cuerpo JSON */
        }
        if (res.status === 401 && path !== '/api/state') location.reload(); // la sesión caducó: se vuelve a la pantalla de acceso
        throw Object.assign(new Error(msg), { status: res.status });
      }
      return await res.json();
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('El servidor no respondió a tiempo');
      if (e instanceof TypeError) throw new Error('No hay conexión con el servidor'); // el navegador solo dice "Failed to fetch"
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Vuelca la respuesta de /api/state en el estado de la web. Devuelve true si hay algún análisis. */
  function applyServerState(st) {
    state.server = { config: st.config, lastCycle: st.lastCycle, demo: st.demo, auth: !!st.auth };
    settings.symbols = st.config.symbols.slice();
    if (!st.config.intervals.includes(settings.interval)) settings.interval = st.config.intervals[0];
    if (!settings.symbols.includes(state.selected)) {
      state.selected = settings.symbols[0];
      settings.selected = state.selected;
    }
    let any = false;
    for (const sym of settings.symbols) {
      const pair = st.pairs && st.pairs[sym] && st.pairs[sym][settings.interval];
      if (!pair) {
        delete state.analysis[sym];
        delete state.live[sym];
        continue;
      }
      any = true;
      const prev = state.analysis[sym] && state.analysis[sym].signal;
      if (prev && prev !== pair.signal) state.flash.add(sym);
      state.analysis[sym] = pair;
      state.live[sym] = { price: pair.livePrice, change24: pair.change24 };
    }
    for (const k of Object.keys(state.analysis)) if (!settings.symbols.includes(k)) delete state.analysis[k];
    return any;
  }

  /** Descarga las velas del par (todas, o solo las últimas si ya hay) para el gráfico y el simulador. */
  async function loadServerCandles(sym, generation) {
    const have = state.candles[sym];
    const since = have && have.length > 3 ? have[have.length - 3].time : 0;
    const out = await getJson(`/api/candles?symbol=${encodeURIComponent(sym)}&interval=${encodeURIComponent(settings.interval)}${since ? `&since=${since}` : ''}`);
    if (generation !== state.generation) return;
    const fresh = out.candles.map((c) => ({ time: c[0], open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5], closed: !!c[6] }));
    state.candles[sym] = since ? MarketData.mergeCandles(have, fresh).slice(-CANDLES_MAX) : fresh;
  }

  const ALERT_SIGNAL = { entry: 'ENTRAR', exit: 'ESPERAR', avoid: 'EVITAR' };

  /** Avisos del servidor: rellena el historial y avisa de los nuevos (con sonido y notificación si están activados). */
  async function loadServerAlerts(generation) {
    const { alerts } = await getJson('/api/alerts?limit=50');
    if (generation !== state.generation) return;
    const shown = alerts.filter((a) => a.status !== 'suppressed'); // los antiguos que el servidor no envió no se enseñan
    const fresh = shown.filter((a) => a.id > state.lastAlertId).reverse(); // del más antiguo al más nuevo
    const first = state.lastAlertId === 0;
    state.log = shown.map((a) => ({ t: a.createdAt, symbol: a.symbol, event: a.event, signal: a.signal || ALERT_SIGNAL[a.event], title: a.title, body: a.body, demo: a.title.startsWith('[Demo]') }));
    if (alerts.length) state.lastAlertId = Math.max(state.lastAlertId, ...alerts.map((a) => a.id));
    else state.lastAlertId = state.lastAlertId || 0.5; // distingue "ya cargado, sin avisos" de "primera carga"
    if (!first) for (const a of fresh) deliver({ signal: a.signal || ALERT_SIGNAL[a.event], title: a.title, body: a.body, symbol: a.symbol }, a.event, settings.alerts.enabled);
  }

  async function refreshFromServer() {
    if (state.refreshing) return;
    state.refreshing = true;
    const generation = state.generation;
    renderStatus();
    let waiting = false;
    try {
      const st = await getJson('/api/state');
      if (generation !== state.generation) return;
      waiting = !applyServerState(st);
      state.connection = { state: 'live', details: [] };
      state.lastOk = Date.now();
      renderAll(); // lo ya conocido primero; luego velas y avisos
      await Promise.allSettled([loadServerCandles(state.selected, generation), loadServerAlerts(generation)]);
    } catch (e) {
      if (generation !== state.generation) return;
      state.connection = { state: 'error', details: [e.message] };
    } finally {
      if (generation === state.generation) state.refreshing = false;
    }
    if (generation !== state.generation) return;
    state.nextAt = Date.now() + (waiting ? 5000 : REFRESH_MS);
    renderAll();
  }

  /** ¿Sirve esta página el servidor de Radar de trading? Si es así, pasa a modo servidor. */
  async function detectServer() {
    if (location.protocol === 'file:' || /[?&]local\b/.test(location.search)) return false;
    try {
      const st = await getJson('/api/state', 2500);
      if (!st || !st.config || !st.pairs) return false;
      state.source = 'server';
      applyServerState(st);
      return true;
    } catch (_) {
      return false;
    }
  }

  // ───────────────────────── Avisos ─────────────────────────

  let audioCtx = null;
  function ensureAudio() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (_) {
      audioCtx = null;
    }
  }
  function tone(freq, start, dur) {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'sine';
    o.frequency.value = freq;
    const t0 = audioCtx.currentTime + start;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(0.14, t0 + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g).connect(audioCtx.destination);
    o.start(t0);
    o.stop(t0 + dur + 0.05);
  }
  function beep(event) {
    if (!audioCtx || !settings.alerts.sound) return;
    if (event === 'entry') {
      tone(660, 0, 0.18);
      tone(880, 0.16, 0.3);
    } else if (event === 'exit') {
      tone(520, 0, 0.18);
      tone(390, 0.16, 0.3);
    } else {
      tone(330, 0, 0.4);
    }
  }

  function alertText(sym, event, a, demo) {
    const name = pretty(sym);
    const tf = TF_LABEL[settings.interval];
    const prefix = demo ? '[Demo] ' : '';
    if (event === 'entry') {
      const p = a.plan;
      return {
        signal: 'ENTRAR',
        title: `${prefix}${name}: señal de entrada`,
        body: `Velas de ${tf}. Precio ${fmtPrice(a.price)}. Stop ${fmtPrice(p.stop)} (${fmtPct(-p.stopPct)}), objetivo ${fmtPrice(p.target)} (${fmtPct(p.targetPct)}).`,
      };
    }
    if (event === 'exit') {
      return {
        signal: 'ESPERAR',
        title: `${prefix}${name}: la entrada pierde fuerza`,
        body: `Velas de ${tf}. La puntuación bajó a ${fmtSigned(a.score)}. Si estás dentro, revisa tu salida.`,
      };
    }
    return {
      signal: 'EVITAR',
      title: `${prefix}${name}: no entres`,
      body: `Velas de ${tf}. Tendencia bajista (puntuación ${fmtSigned(a.score)}).`,
    };
  }

  function fireAlert(sym, event, a) {
    const text = alertText(sym, event, a, settings.demo);
    const entry = { t: Date.now(), symbol: sym, event, signal: text.signal, title: text.title, body: text.body, demo: settings.demo };
    state.log.unshift(entry);
    state.log = state.log.slice(0, MAX_LOG);
    store.set(LOG_KEY, state.log);
    deliver(entry, event, settings.alerts.enabled);
    renderLog();
  }

  /** Muestra el aviso en pantalla y, si `loud`, también suena y se envía como notificación. */
  function deliver(entry, event, loud) {
    toast(entry);
    if (loud) {
      beep(event);
      try {
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification(entry.title, { body: entry.body, tag: `${entry.symbol || 'test'}-${event}` });
        }
      } catch (_) {
        /* algunos navegadores móviles no permiten el constructor */
      }
    }
    if (document.hidden) {
      state.unread++;
      document.title = `(${state.unread}) ${entry.title}`;
    }
  }

  /** El aviso de prueba enseña cómo suena y se ve, pero no se guarda en el historial. */
  function testAlert() {
    ensureAudio();
    deliver(
      { signal: 'ENTRAR', title: 'Aviso de prueba', body: 'Así sonará y se verá un aviso de entrada.', symbol: null },
      'entry',
      true
    );
  }

  function toast(entry) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.dataset.signal = entry.signal;
    el.innerHTML =
      `<span class="toast__icon">${ICON[entry.signal]}</span>` +
      `<span class="toast__title">${esc(entry.title)}</span>` +
      `<button class="toast__close" type="button" aria-label="Cerrar aviso">×</button>` +
      `<span class="toast__body">${esc(entry.body)}</span>`;
    const close = () => el.remove();
    el.querySelector('.toast__close').addEventListener('click', close);
    $('toasts').prepend(el);
    setTimeout(close, 9000);
  }

  async function enableAlerts() {
    settings.alerts.enabled = true;
    ensureAudio();
    if ('Notification' in window && Notification.permission === 'default') {
      try {
        await Notification.requestPermission();
      } catch (_) {
        /* se mantiene solo el aviso en pantalla */
      }
    }
    saveSettings();
    renderAlertsButton();
    beep('entry');
  }

  function disableAlerts() {
    settings.alerts.enabled = false;
    saveSettings();
    renderAlertsButton();
  }

  function renderAlertsButton() {
    const b = $('btn-alerts');
    const on = settings.alerts.enabled;
    b.setAttribute('aria-pressed', String(on));
    b.textContent = on ? 'Avisos activados' : 'Activar avisos';
    b.classList.toggle('btn--primary', !on);
    b.classList.toggle('btn--on', on);
    const denied = 'Notification' in window && Notification.permission === 'denied';
    b.title = on && denied ? 'Las notificaciones del navegador están bloqueadas: los avisos suenan y se ven en la página.' : '';
  }

  // ───────────────────────── Pintado: lista ─────────────────────────

  function scaleHTML(score, big) {
    const enter = cfg().enterScore;
    const avoid = Strategy.DEFAULTS.avoidScore;
    const pos = (v) => (((clamp(v, -100, 100) + 100) / 200) * 100).toFixed(2);
    let h =
      `<div class="scale${big ? ' scale--big' : ''}" role="img" aria-label="Puntuación ${fmtSigned(score)} en una escala de menos 100 a más 100">` +
      `<span class="scale__zone scale__zone--avoid" style="width:${pos(avoid)}%"></span>` +
      `<span class="scale__zone scale__zone--enter" style="left:${pos(enter)}%"></span>` +
      `<span class="scale__dot" style="left:${pos(score)}%">${big ? fmtSigned(score) : ''}</span></div>`;
    if (big) {
      const mid = (Number(pos(avoid)) + Number(pos(enter))) / 2;
      h +=
        `<div class="scale__labels" aria-hidden="true">` +
        `<span style="left:${Number(pos(avoid)) / 2}%">Evitar</span>` +
        `<span class="scale__edge" style="left:${pos(avoid)}%">${fmtSigned(avoid)}</span>` +
        `<span style="left:${mid}%">Esperar</span>` +
        `<span class="scale__edge" style="left:${pos(enter)}%">${fmtSigned(enter)}</span>` +
        `<span style="left:${(Number(pos(enter)) + 100) / 2}%">Entrar</span></div>`;
    }
    return h;
  }

  function change24(sym) {
    if (state.live[sym]) return state.live[sym].change24;
    const cs = state.candles[sym];
    if (!cs || cs.length < 3) return null;
    const bars = Math.round(86400 / MarketData.INTERVAL_SEC[settings.interval]);
    const ref = cs.length - 1 - bars;
    if (ref < 0) return null;
    return (cs[cs.length - 1].close / cs[ref].close - 1) * 100;
  }

  function rowHTML(sym) {
    const a = state.analysis[sym];
    const err = state.errors[sym];
    const livePrice = priceOf(sym);
    const selected = sym === state.selected;
    const name = `<span class="row__pair">${esc(pretty(sym))}</span>`;
    const flash = state.flash.has(sym) ? ' row--flash' : '';

    if (err && livePrice == null) {
      return (
        `<li><div class="row row--static">` +
        `<span class="row__icon"></span><span class="row__name">${name}</span><span class="row__price">–</span>` +
        `<span class="row__msg">${esc(err.msg)}${err.removable ? ` <button class="row__remove" type="button" data-remove="${esc(sym)}">Quitar</button>` : ''}</span>` +
        `</div></li>`
      );
    }
    if (livePrice == null || !a) {
      return (
        `<li><button class="row" type="button" data-symbol="${esc(sym)}" aria-pressed="${selected}">` +
        `<span class="row__icon"></span><span class="row__name">${name}<span class="row__word">${isServer() ? 'Esperando análisis' : 'Cargando…'}</span></span><span class="row__price">–</span>` +
        `<span class="row__msg"></span></button></li>`
      );
    }
    const price = livePrice;
    const chg = change24(sym);
    const chgCls = chg > 0 ? ' row__chg--up' : chg < 0 ? ' row__chg--down' : '';
    if (a.noModels) {
      return (
        `<li><button class="row" type="button" data-symbol="${esc(sym)}" aria-pressed="${selected}">` +
        `<span class="row__icon"></span><span class="row__name">${name}<span class="row__word">Sin modelos</span></span>` +
        `<span class="row__price">${fmtPrice(price)}</span><span class="row__msg">Ningún modelo pudo opinar. Revisa los modelos en Ajustes.</span></button></li>`
      );
    }
    if (a.insufficient) {
      return (
        `<li><button class="row" type="button" data-symbol="${esc(sym)}" aria-pressed="${selected}">` +
        `<span class="row__icon"></span><span class="row__name">${name}<span class="row__word">Pocos datos</span></span>` +
        `<span class="row__price">${fmtPrice(price)}</span><span class="row__msg">Hacen falta unas 200 velas para analizar este par.</span></button></li>`
      );
    }
    return (
      `<li><button class="row${flash}" type="button" data-symbol="${esc(sym)}" data-signal="${a.signal}" aria-pressed="${selected}">` +
      `<span class="row__icon">${ICON[a.signal]}</span>` +
      `<span class="row__name">${name}<span class="row__word">${WORD[a.signal]}</span></span>` +
      `<span class="row__price">${fmtPrice(price)}</span>` +
      scaleHTML(a.score, false) +
      `<span class="row__chg${chgCls}">${chg == null ? '' : fmtPct(chg)}</span></button></li>`
    );
  }

  function renderBoard() {
    const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.symbol : null;
    $('rows').innerHTML = settings.symbols.map(rowHTML).join('');
    state.flash.clear();
    if (focused) {
      const el = $('rows').querySelector(`[data-symbol="${focused}"]`);
      if (el) el.focus({ preventScroll: true });
    }
  }

  // ───────────────────────── Pintado: detalle ─────────────────────────

  function renderHero() {
    const sym = state.selected;
    const a = state.analysis[sym];
    const livePrice = priceOf(sym);
    const demoTag = isDemo() ? '<span class="tag">Datos simulados</span>' : '';
    if (livePrice == null || !a) {
      const err = state.errors[sym];
      $('hero').innerHTML =
        `<div class="decision"><div class="decision__top"><h2 class="decision__pair">${esc(pretty(sym))}</h2></div>` +
        `<p class="decision__why">${err ? esc(err.msg) : isServer() ? 'El servidor aún no ha analizado este par. Se actualizará solo.' : 'Analizando el mercado…'}</p></div>`;
      return;
    }
    const price = livePrice;
    const chg = change24(sym);
    const chgCls = chg > 0 ? ' decision__chg--up' : chg < 0 ? ' decision__chg--down' : '';
    if (a.insufficient) {
      $('hero').innerHTML =
        `<div class="decision"><div class="decision__top"><h2 class="decision__pair">${esc(pretty(sym))}</h2>` +
        `<span class="decision__price">${fmtPrice(price)}</span>${demoTag}</div>` +
        `<p class="decision__why">Este par tiene muy pocas velas para analizarlo con fiabilidad (hacen falta unas 200).</p></div>`;
      return;
    }
    const sec = MarketData.INTERVAL_SEC[settings.interval];
    const ageText =
      (a.age === 1 ? 'desde la última vela' : a.age >= 200 ? 'hace más de 200 velas' : `desde hace ${a.age} velas`) +
      (remoteInvolved(a) && a.age > 1 ? ' (según los modelos locales)' : '');
    const agreeFact =
      a.ensemble && a.ensemble.total > 1 ? `<div><dt>Modelos de acuerdo</dt><dd>${a.ensemble.agree} de ${a.ensemble.total}</dd></div>` : '';
    const stale =
      a.signal === 'ENTRAR' && a.age >= 10
        ? `<p class="decision__note">La señal lleva ${a.age} velas activa: puede que ya se haya recorrido buena parte del movimiento.</p>`
        : '';
    $('hero').innerHTML =
      `<div class="decision" data-signal="${a.signal}">` +
      `<div class="decision__top"><h2 class="decision__pair">${esc(pretty(sym))}</h2>` +
      `<span class="decision__price">${fmtPrice(price)}</span>` +
      (chg == null ? '' : `<span class="decision__chg${chgCls}">${fmtPct(chg)} en 24 h</span>`) +
      `${demoTag}</div>` +
      `<p class="decision__word">${WORD[a.signal]}</p>` +
      `<p class="decision__why">${esc(a.summary)}</p>${stale}` +
      scaleHTML(a.score, true) +
      `<dl class="facts">` +
      `<div><dt>Puntuación</dt><dd>${fmtSigned(a.score)} de 100</dd></div>` +
      `<div><dt>Analizada al cierre de</dt><dd>${fmtTime((a.time + sec) * 1000)}</dd></div>` +
      `<div><dt>Señal activa</dt><dd>${ageText}</dd></div>` + agreeFact +
      `</dl></div>`;
  }

  /** ", solo 1 h" si el modelo está entrenado para temporalidades concretas. */
  const intervalsList = (m) => (m.intervals || []).map((i) => TF_LABEL[i] || i).join(' y ');
  const intervalsText = (m) => (m.intervals && m.intervals.length ? `, solo ${intervalsList(m)}` : '');

  const MODEL_STATUS_TEXT = {
    timeout: 'No respondió a tiempo.',
    insufficient: 'Necesita más velas de las disponibles.',
  };

  function modelRowHTML(m) {
    const kind = m.kind === 'remote' ? 'remoto' : 'local';
    const meta = `${kind}, versión ${m.version}${m.weight !== 1 ? `, peso ${fmtNum(m.weight, 1)}` : ''}`;
    const name = `<span class="model__name">${esc(m.name)}<span class="model__meta">${esc(meta)}</span></span>`;
    if (m.status !== 'ok') {
      const why =
        m.status === 'not-applicable'
          ? `No aplica a velas de ${TF_LABEL[settings.interval] || settings.interval}: solo está entrenado para velas de ${intervalsList(m)}.`
          : MODEL_STATUS_TEXT[m.status] || `No disponible: ${m.error || 'error'}`;
      return `<li class="model model--off">${name}<span class="model__off">${esc(why)}</span></li>`;
    }
    const w = Math.round(Math.abs(m.score) / 2);
    const cls = m.score > 0 ? 'pos' : m.score < 0 ? 'neg' : '';
    const reasons =
      m.id === 'rules' || !m.reasons.length
        ? ''
        : `<span class="model__reasons">${m.reasons.slice(0, 3).map((r) => `${esc(r.label)}${r.detail ? `: ${esc(r.detail)}` : ''}`).join('<br>')}</span>`;
    return (
      `<li class="model">${name}` +
      `<span class="model__bar model__bar--${cls || 'zero'}" style="--w:${w}%" aria-hidden="true"></span>` +
      `<span class="model__score ${cls}">${fmtSigned(Math.round(m.score))}</span>` +
      `<span class="model__conf">confianza ${fmtNum(m.confidence * 100, 0)} %</span>${reasons}</li>`
    );
  }

  function renderModels() {
    const a = state.analysis[state.selected];
    const list = $('models');
    const cons = $('models-consensus');
    if (!a || a.insufficient) {
      list.innerHTML = '';
      cons.textContent = '';
      return;
    }
    list.innerHTML = a.models.map(modelRowHTML).join('');
    const failed = a.models.filter((m) => m.status === 'error' || m.status === 'timeout').length;
    const failNote = failed ? ` ${failed === 1 ? 'Un modelo no ha podido opinar y no cuenta' : `${failed} modelos no han podido opinar y no cuentan`} en el consenso.` : '';
    if (!a.ensemble) {
      cons.textContent = 'Ningún modelo ha podido opinar sobre esta vela, así que no hay señal.';
    } else if (a.ensemble.total === 1) {
      cons.textContent = failed
        ? `El consenso (${fmtSigned(a.score)}) sale de un solo modelo.${failNote}`
        : `Con un solo modelo, el consenso es su propia opinión (${fmtSigned(a.score)}).${isServer() ? '' : ' Puedes añadir más en Gestionar modelos.'}`;
    } else {
      cons.textContent = `Consenso ${fmtSigned(a.score)} de 100: ${a.ensemble.agree} de ${a.ensemble.total} modelos coinciden en la dirección. Cada opinión pesa según su peso y su confianza.${failNote}`;
    }
  }

  function renderFactors() {
    const a = state.analysis[state.selected];
    const hint = $('factors-hint');
    if (!a || a.insufficient) {
      hint.textContent = '';
      $('factors').innerHTML = '';
      $('blockers').innerHTML = '';
      return;
    }
    hint.textContent = `Así puntúan las reglas de tendencia: cada factor suma o resta puntos y la suma es ${fmtSigned(a.raw)}${a.trending ? '' : `, que baja a ${fmtSigned(a.rulesScore)} por mercado lateral`}.`;
    $('factors').innerHTML = a.factors
      .map((f) => {
        const w = f.max ? Math.round((Math.abs(f.points) / f.max) * 50) : 0;
        const pts = f.max
          ? `<span class="factor__pts">${fmtSigned(f.points)}<span class="factor__bar" style="--w:${w}%"></span></span>`
          : '<span class="factor__pts"></span>';
        return (
          `<li class="factor factor--${f.state}">${FACTOR_ICON[f.state] || FACTOR_ICON.neutral}` +
          `<span class="factor__label">${esc(f.label)}</span>${pts}` +
          `<span class="factor__detail">${esc(f.detail)}</span></li>`
        );
      })
      .join('');
    $('blockers').innerHTML = a.blockers.length
      ? `<div class="blockers"><strong>Por qué no se entra ahora</strong><ul>${a.blockers.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>`
      : '';
  }

  function renderPlan() {
    const sym = state.selected;
    const a = state.analysis[sym];
    if (!a || a.insufficient) {
      $('ladder').innerHTML = '';
      $('calc-out').innerHTML = '';
      $('plan-note').disabled = true;
      state.planSize = null;
      $('plan-hint').textContent = '';
      return;
    }
    // Los niveles se calculan sobre el precio actual: es el que pagarías al entrar ahora.
    const p = Strategy.makePlan(priceOf(sym) ?? a.price, a.values.atr, cfg());
    const enter = a.signal === 'ENTRAR';
    $('plan-title').textContent = enter ? 'Plan de operación' : 'Así sería una operación ahora';
    $('plan-hint').textContent = enter
      ? 'Niveles calculados sobre el precio actual, con el tamaño típico de las velas (ATR).'
      : 'La estrategia no recomienda entrar ahora. Esto es solo una referencia de cómo quedarían los niveles con el precio actual.';
    $('ladder').innerHTML =
      `<div class="ladder__seg ladder__seg--target" style="flex:${p.rr}"><span>Objetivo</span><span><b>${fmtPrice(p.target)}</b> <span class="ladder__pct">${fmtPct(p.targetPct)}</span></span></div>` +
      `<div class="ladder__entry"><span>Entrada</span><b>${fmtPrice(p.entry)}</b></div>` +
      `<div class="ladder__seg ladder__seg--stop" style="flex:1"><span>Stop</span><span><b>${fmtPrice(p.stop)}</b> <span class="ladder__pct">${fmtPct(-p.stopPct)}</span></span></div>`;

    const q = quoteOf(sym);
    const base = baseOf(sym);
    const sum = accountSummary();
    const size = Account.sizeNew({
      capital: settings.capital,
      riskPct: settings.riskPct,
      entry: p.entry,
      stop: p.stop,
      free: sum.free,
      openRisk: sum.openRisk,
      maxOpenRiskPct: account.maxOpenRiskPct,
      feePct: account.feePct,
    });
    state.planSize = size && { symbol: sym, qty: size.qty, entry: p.entry, stop: p.stop, target: p.target };
    $('plan-note').disabled = !size || !(size.qty > 0);
    if (!size) {
      $('calc-out').innerHTML = '<p>Indica un capital y un riesgo mayores que cero en “Mi cuenta”.</p>';
      return;
    }
    const held = account.positions.filter((x) => x.symbol === sym).length;
    const netGain = size.actualRisk * p.rr - size.feeCost;
    const note = {
      cash: sum.invested > 0
        ? `Limitado por el dinero libre de tu cuenta (${fmtNum(Math.max(0, sum.free), 2)} ${esc(q)}): arriesgas menos de lo previsto.`
        : 'El stop está tan cerca que la posición superaría tu capital. Se limita al 100 % (sin apalancamiento), así que arriesgas menos de lo previsto.',
      'risk-limit': `Limitado para no pasar tu riesgo total máximo (${fmtNum(account.maxOpenRiskPct, 1)} % del capital): arriesgas menos de lo previsto.`,
      'no-room': `No queda margen: ya tienes abierto todo el riesgo que fijaste como máximo (${fmtNum(account.maxOpenRiskPct, 1)} %). Cantidad recomendada: 0.`,
    }[size.limitedBy];
    $('calc-out').innerHTML =
      (held ? `<p class="calc__warn">Ya tienes ${held === 1 ? 'una posición abierta' : `${held} posiciones abiertas`} en este par. Esta operación sumaría exposición al mismo activo.</p>` : '') +
      `<p>Cantidad a comprar: <strong>${fmtQty(size.qty)} ${esc(base)}</strong> (${fmtNum(size.notional, 2)} ${esc(q)}, el ${fmtNum(size.pctOfCapital, 0)} % del capital).</p>` +
      `<p>Si salta el stop pierdes <strong class="neg">${fmtNum(size.actualRisk, 2)} ${esc(q)}</strong> (${fmtNum((size.actualRisk / settings.capital) * 100, 2)} % del capital).</p>` +
      `<p>Si llega al objetivo ganas <strong class="pos">${fmtNum(netGain, 2)} ${esc(q)}</strong> tras comisiones (${fmtNum(size.actualRisk * p.rr, 2)} antes de ellas).</p>` +
      (size.qty > 0 ? `<p>Las comisiones de entrar y salir cuestan ${fmtNum(size.feeCost, 2)} ${esc(q)}, el ${fmtNum((size.feeInR || 0) * 100, 0)} % de lo que arriesgas.</p>` : '') +
      (size.qty > 0 ? `<p>Con esta operación, si saltaran todos tus stops perderías el ${fmtNum(size.openRiskAfterPct, 1)} % del capital.</p>` : '') +
      (note ? `<p class="calc__warn">${note}</p>` : '');
  }

  // ───────────────────────── Mi cuenta ─────────────────────────

  const pricesMap = () => Object.fromEntries(account.positions.map((p) => [p.symbol, priceOf(p.symbol)]));
  const accountSummary = () => Account.summarize(account, settings.capital, pricesMap());
  const unitOf = () => quoteOf(account.positions.length ? account.positions[0].symbol : settings.symbols[0] || 'BTCUSDT') || 'USDT';
  const money = (v, d = 2) => (v > 0 ? '+' : v < 0 ? '−' : '') + fmtNum(Math.abs(v), d);
  const newId = () => `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`.slice(0, 20);

  const STATUS_TEXT = {
    stop: 'Stop alcanzado',
    target: 'Objetivo alcanzado',
    'near-stop': 'Cerca del stop',
    'near-target': 'Cerca del objetivo',
    ok: 'En curso',
    unknown: 'Sin precio en vivo',
  };
  const SIGNAL_NOTE = {
    ENTRAR: 'La señal del par sigue siendo de entrada.',
    ESPERAR: 'La señal del par ha perdido fuerza: revisa si te conviene seguir dentro.',
    EVITAR: 'La señal del par es ahora Evitar: revisa tu salida.',
  };

  /** Situación de la señal de un par para quien ya está dentro: solo "ESPERAR" si la puntuación cayó al umbral de salida. */
  function heldSignal(a) {
    if (!a || a.insufficient || !a.signal) return null;
    if (a.signal === 'EVITAR') return 'EVITAR';
    return a.score <= Strategy.DEFAULTS.exitScore ? 'ESPERAR' : 'A_FAVOR';
  }

  /** Avisa solo de lo que cambia: una posición que se acerca o toca el stop o el objetivo, o un par con posición que pierde fuerza. */
  function checkPositions() {
    if (!account.positions.length) {
      state.posStatus = {};
      return;
    }
    const sum = accountSummary();
    const events = Account.statusChanges(state.posStatus, sum.positions);
    state.posStatus = Object.fromEntries(sum.positions.map((p) => [p.id, p.status]));
    const TEXT = {
      stop: ['EVITAR', 'exit', (n) => `${n}: el precio llegó a tu stop`, 'Si pusiste el stop en el exchange, es posible que ya te haya sacado. Revisa tu cuenta.'],
      'near-stop': ['ESPERAR', 'exit', (n) => `${n}: cerca del stop`, 'El precio está a punto de tocar tu stop.'],
      target: ['ENTRAR', 'entry', (n) => `${n}: objetivo alcanzado`, 'El precio llegó a tu objetivo. Valora cerrar la posición o subir el stop.'],
      'near-target': ['ENTRAR', 'entry', (n) => `${n}: cerca del objetivo`, 'El precio está cerca de tu objetivo.'],
    };
    for (const e of events) {
      const t = TEXT[e.status];
      if (t) deliver({ signal: t[0], title: t[2](pretty(e.symbol)), body: t[3], symbol: e.symbol }, t[1], settings.alerts.enabled);
    }
    const held = account.positions.map((p) => p.symbol);
    const current = {};
    for (const sym of held) {
      const h = heldSignal(state.analysis[sym]);
      if (h) current[sym] = h;
    }
    for (const c of Account.signalChanges(state.posSignal, current, held)) {
      deliver(
        { signal: c.to, title: `${pretty(c.symbol)}: la señal pasó a ${WORD[c.to] || c.to}`, body: 'Tienes una posición abierta en este par. Revisa si te conviene seguir dentro.', symbol: c.symbol },
        c.to === 'EVITAR' ? 'avoid' : 'exit',
        settings.alerts.enabled
      );
    }
    state.posSignal = { ...state.posSignal, ...current };
  }

  function renderAccount() {
    const sum = accountSummary();
    const u = esc(unitOf());
    const over = sum.openRiskPct !== null && sum.openRiskPct > sum.maxOpenRiskPct;
    $('acct-summary').innerHTML =
      '<dl class="acct__sum">' +
      `<div><dt>Libre</dt><dd class="${sum.free < 0 ? 'neg' : ''}">${fmtNum(sum.free, 2)} ${u}</dd></div>` +
      `<div><dt>Invertido</dt><dd>${fmtNum(sum.invested, 2)} <small>(${fmtNum(sum.investedPct ?? 0, 0)} % del capital)</small></dd></div>` +
      `<div><dt>Resultado abierto</dt><dd class="${sum.pnl > 0 ? 'pos' : sum.pnl < 0 ? 'neg' : ''}">${money(sum.pnl)} ${u} <small>(${fmtPct(sum.pnlPct ?? 0)})</small></dd></div>` +
      `<div><dt>Si saltan todos los stops</dt><dd class="${over ? 'neg' : ''}">${sum.openRisk > 0 ? '−' : ''}${fmtNum(sum.openRisk, 2)} ${u} <small>(${fmtNum(sum.openRiskPct ?? 0, 1)} % · límite ${fmtNum(sum.maxOpenRiskPct, 1)} %)</small></dd></div>` +
      '</dl>';

    $('positions').innerHTML = sum.positions
      .map((e) => {
        const pos = account.positions.find((x) => x.id === e.id);
        const a = state.analysis[e.symbol];
        const h = heldSignal(a);
        const note = a && a.signal ? SIGNAL_NOTE[h === 'A_FAVOR' ? 'ENTRAR' : h] || '' : '';
        const q = esc(quoteOf(e.symbol));
        const resultado =
          e.pnl === null
            ? '–'
            : `<span class="${e.pnl > 0 ? 'pos' : e.pnl < 0 ? 'neg' : ''}">${money(e.pnl)} ${q}</span> <small>(${fmtPct(e.pnlPct)}, ${e.rNow > 0 ? '+' : e.rNow < 0 ? '−' : ''}${fmtNum(Math.abs(e.rNow), 1)} R)</small>`;
        const stopCell = `${fmtPrice(pos.stop)} <small>${e.status === 'stop' ? '(alcanzado)' : e.toStopPct === null ? '' : `(${fmtPct(-e.toStopPct)})`}</small>`;
        const targetCell = pos.target ? `${fmtPrice(pos.target)} <small>${e.status === 'target' ? '(alcanzado)' : e.toTargetPct === null ? '' : `(${fmtPct(e.toTargetPct)})`}</small>` : '–';
        return (
          `<li class="posrow" data-status="${e.status}">` +
          `<div class="posrow__head"><button type="button" class="posrow__name" data-act="select" data-id="${esc(e.id)}">${esc(pretty(e.symbol))}</button>` +
          `<span class="posrow__badge">${STATUS_TEXT[e.status]}</span></div>` +
          '<dl class="posrow__grid">' +
          `<div><dt>Cantidad</dt><dd>${fmtQty(pos.qty)} ${esc(baseOf(e.symbol))}</dd></div>` +
          `<div><dt>Entrada</dt><dd>${fmtPrice(pos.entry)}</dd></div>` +
          `<div><dt>Ahora</dt><dd>${e.price === null ? '–' : fmtPrice(e.price)}</dd></div>` +
          `<div><dt>Resultado</dt><dd>${resultado}</dd></div>` +
          `<div><dt>Stop</dt><dd>${stopCell}</dd></div>` +
          `<div><dt>Objetivo</dt><dd>${targetCell}</dd></div>` +
          '</dl>' +
          (pos.note ? `<p class="posrow__note">${esc(pos.note)}</p>` : '') +
          (note ? `<p class="posrow__note">${esc(note)}</p>` : '') +
          `<div class="posrow__actions"><button type="button" class="btn btn--small" data-act="edit" data-id="${esc(e.id)}">Editar</button>` +
          `<button type="button" class="btn btn--quiet btn--small" data-act="remove" data-id="${esc(e.id)}">Quitar</button></div>` +
          '</li>'
        );
      })
      .join('');

    $('acct-warnings').innerHTML = sum.warnings.length
      ? `<div class="acct__warn">${sum.warnings.map((w) => `<p data-level="${w.level}">${esc(w.text)}</p>`).join('')}</div>`
      : '';
    if (!account.positions.length) {
      $('positions').innerHTML = '';
      $('acct-warnings').innerHTML = '<div class="acct__warn"><p data-level="info">Sin posiciones abiertas: todo tu capital está libre. Cuando compres, anótalo aquí para ver tu exposición y tu riesgo real.</p></div>';
    }
  }

  let editingId = null;

  function openPosDialog(prefill = {}, id = null) {
    editingId = id;
    const symbols = [...new Set([...(prefill.symbol ? [prefill.symbol] : []), ...settings.symbols])];
    $('pos-symbol').innerHTML = symbols.map((s) => `<option value="${esc(s)}">${esc(pretty(s))}</option>`).join('');
    $('pos-symbol').value = prefill.symbol || state.selected;
    const put = (el, v) => ($(el).value = v === undefined || v === null ? '' : String(v));
    put('pos-qty', prefill.qty);
    put('pos-entry', prefill.entry);
    put('pos-stop', prefill.stop);
    put('pos-target', prefill.target);
    put('pos-note', prefill.note);
    $('pos-title').textContent = id ? 'Editar posición' : 'Añadir posición';
    $('pos-error').textContent = '';
    updatePosPreview();
    $('pos-dialog').showModal();
  }

  const readPosForm = () => ({
    symbol: $('pos-symbol').value,
    qty: $('pos-qty').value,
    entry: $('pos-entry').value,
    stop: $('pos-stop').value,
    target: $('pos-target').value,
    note: $('pos-note').value,
  });

  function updatePosPreview() {
    const r = Account.parsePosition(readPosForm(), { id: 'preview' });
    if (!r.ok) {
      $('pos-preview').textContent = '';
      return;
    }
    const p = r.position;
    const q = quoteOf(p.symbol);
    const risk = p.qty * (p.entry - p.stop);
    $('pos-preview').textContent =
      `Coste: ${fmtNum(p.qty * p.entry, 2)} ${q}. Si salta el stop pierdes ${fmtNum(risk, 2)} ${q} (${fmtNum((risk / settings.capital) * 100, 2)} % del capital).` +
      (p.target ? ` Si llega al objetivo ganas ${fmtNum(p.qty * (p.target - p.entry), 2)} ${q}.` : '');
  }

  function savePosDialog(ev) {
    ev.preventDefault();
    const raw = readPosForm();
    const r = Account.parsePosition(raw, { id: editingId || newId() });
    if (!r.ok) {
      $('pos-error').textContent = r.error;
      return;
    }
    if (!editingId && account.positions.length >= Account.MAX_POSITIONS) {
      $('pos-error').textContent = `Como máximo se pueden anotar ${Account.MAX_POSITIONS} posiciones.`;
      return;
    }
    if (editingId) {
      const i = account.positions.findIndex((p) => p.id === editingId);
      if (i < 0) return;
      account.positions[i] = { ...r.position, openedAt: account.positions[i].openedAt };
    } else {
      account.positions.push({ ...r.position, openedAt: Date.now() });
    }
    saveAccount();
    $('pos-dialog').close();
    renderAll();
  }

  function exportAccount() {
    const data = { app: 'radar-trading', version: 1, savedAt: new Date().toISOString(), capital: settings.capital, riskPct: settings.riskPct, account };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `radar-cuenta-${data.savedAt.slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function importAccount(file) {
    const info = (title, body) => toast({ signal: 'ESPERAR', title, body });
    if (!file) return;
    if (file.size > 200 * 1024) return info('No se pudo cargar la copia', 'El archivo es demasiado grande.');
    try {
      const data = JSON.parse(await file.text());
      if (!data || data.app !== 'radar-trading' || data.version !== 1 || typeof data.account !== 'object') throw new Error('formato');
      if (account.positions.length && !confirm('Esto sustituye tus posiciones y tu capital actuales por los de la copia. ¿Continuar?')) return;
      Object.assign(account, Account.sanitize(data.account));
      settings.capital = num(data.capital, 1, 1e9, settings.capital);
      settings.riskPct = num(data.riskPct, 0.1, 10, settings.riskPct);
      saveSettings();
      saveAccount();
      state.posStatus = {};
      renderInputs();
      renderAll();
      info('Copia cargada', `${account.positions.length} posición(es) recuperada(s).`);
    } catch (_) {
      info('No se pudo cargar la copia', 'El archivo no es una copia válida de Radar de trading.');
    }
  }

  function bindAccount() {
    $('pos-add').addEventListener('click', () => openPosDialog({ symbol: state.selected }));
    $('pos-close').addEventListener('click', () => $('pos-dialog').close());
    $('pos-cancel').addEventListener('click', () => $('pos-dialog').close());
    $('pos-dialog').addEventListener('click', (ev) => {
      if (ev.target === $('pos-dialog')) $('pos-dialog').close();
    });
    $('pos-form').addEventListener('submit', savePosDialog);
    $('pos-form').addEventListener('input', updatePosPreview);
    $('plan-note').addEventListener('click', () => {
      const z = state.planSize;
      if (!z || !(z.qty > 0)) return;
      const round = (v) => Number(v.toPrecision(6));
      openPosDialog({ symbol: z.symbol, qty: round(z.qty), entry: round(z.entry), stop: round(z.stop), target: round(z.target), note: 'Ajusta con lo que realmente pagaste' });
    });
    $('positions').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-act]');
      if (!b) return;
      const pos = account.positions.find((p) => p.id === b.dataset.id);
      if (!pos) return;
      if (b.dataset.act === 'select') {
        if (settings.symbols.includes(pos.symbol)) select(pos.symbol);
      } else if (b.dataset.act === 'edit') {
        openPosDialog(pos, pos.id);
      } else if (b.dataset.act === 'remove' && confirm(`¿Quitar la posición de ${pretty(pos.symbol)} de la lista? Esto no cierra nada en tu exchange.`)) {
        account.positions = account.positions.filter((p) => p.id !== pos.id);
        saveAccount();
        renderAll();
      }
    });
    $('acct-export').addEventListener('click', exportAccount);
    $('acct-import').addEventListener('click', () => $('acct-file').click());
    $('acct-file').addEventListener('change', () => {
      importAccount($('acct-file').files[0]);
      $('acct-file').value = '';
    });
    $('btn-logout').addEventListener('click', async () => {
      try {
        await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      } finally {
        location.reload();
      }
    });
  }

  // ───────────────────────── Gráfico ─────────────────────────

  let priceChart = null;
  let equityChart = null;

  function renderChart() {
    const sym = state.selected;
    const cs = state.candles[sym];
    const has = !!(cs && cs.length);
    $('chart').hidden = !has;
    $('chart-empty').hidden = has;
    $('chart-legend').hidden = !has;
    if (!has) return;
    if (!priceChart) {
      priceChart = new ChartView.PriceChart($('chart'));
      priceChart.setView(settings.view);
    }
    const ind = Strategy.indicators(cs);
    priceChart.show({ key: `${state.source}:${sym}:${settings.interval}:${settings.demo}`, candles: cs, ind });
    if (!state.backtest) priceChart.setMarkers([]);
    renderLegend();
  }

  function renderLegend() {
    const p = ChartView.palette();
    const items = [];
    if (settings.view.ma) {
      items.push(`<span><i style="background:${p.ema20}"></i>Media 20</span>`);
      items.push(`<span><i style="background:${p.ema50}"></i>Media 50</span>`);
      items.push(`<span><i style="background:${p.ema200}"></i>Media 200</span>`);
    }
    if (settings.view.bb) items.push(`<span><i style="background:${p.band}"></i>Bandas de Bollinger</span>`);
    items.push('<span>Debajo: RSI y MACD</span>');
    $('chart-legend').innerHTML = items.join('');
  }

  // ───────────────────────── Simulación (backtest) ─────────────────────────

  function destroyEquity() {
    if (equityChart) equityChart.destroy();
    equityChart = null;
  }

  function runBacktest() {
    destroyEquity();
    const sym = state.selected;
    const cs = state.candles[sym];
    const out = $('bt-out');
    if (!cs) {
      out.innerHTML = '<p class="section__hint">Todavía no hay velas cargadas para este par.</p>';
      return;
    }
    let res;
    try {
      res = Strategy.backtest(cs, cfg(), { scorer: Models.syncScorer(registry, { interval: settings.interval }) });
    } catch (e) {
      out.innerHTML = `<p class="section__hint">No se pudo simular: ${esc(e.message)}</p>`;
      state.backtest = null;
      return;
    }
    if (res.insufficient) {
      out.innerHTML = '<p class="section__hint">No hay suficientes velas para simular (hacen falta unas 240).</p>';
      state.backtest = null;
      return;
    }
    state.backtest = { symbol: sym, interval: settings.interval, res };
    const s = res.stats;
    const cls = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
    const pf = s.profitFactor == null ? '–' : Number.isFinite(s.profitFactor) ? fmtNum(s.profitFactor, 2) : 'sin pérdidas';
    const beat = s.totalReturnPct > s.buyHoldPct;
    const lowSample = s.trades < 30;
    const tf = TF_LABEL[settings.interval];

    out.innerHTML =
      `<p class="section__hint">${esc(pretty(sym))}, velas de ${tf}. Del ${dateFmt.format(new Date(s.from * 1000))} al ${dateFmt.format(new Date(s.to * 1000))} (${s.bars} velas), con comisión del ${Strategy.DEFAULTS.feePct} % y deslizamiento del ${Strategy.DEFAULTS.slippagePct} % por orden.</p>` +
      `<table class="versus"><thead><tr><th></th><th scope="col">Estrategia</th><th scope="col">Comprar y mantener</th></tr></thead><tbody>` +
      `<tr><td>Resultado</td><td class="${cls(s.totalReturnPct)}">${fmtPct(s.totalReturnPct)}</td><td class="${cls(s.buyHoldPct)}">${fmtPct(s.buyHoldPct)}</td></tr>` +
      `<tr><td>Mayor caída desde un máximo</td><td>${fmtNum(s.maxDrawdownPct, 1)} %</td><td>${fmtNum(s.buyHoldDrawdownPct, 1)} %</td></tr>` +
      `</tbody></table>` +
      `<dl class="kv">` +
      `<div><dt>Operaciones</dt><dd>${s.trades}</dd></div>` +
      `<div><dt>Acertadas</dt><dd>${s.winRate == null ? '–' : fmtNum(s.winRate, 0) + ' %'}</dd></div>` +
      `<div><dt>Ganancia media</dt><dd class="pos">${s.avgWinPct == null ? '–' : fmtPct(s.avgWinPct, 2)}</dd></div>` +
      `<div><dt>Pérdida media</dt><dd class="neg">${s.avgLossPct == null ? '–' : fmtPct(s.avgLossPct, 2)}</dd></div>` +
      `<div><dt>Factor de beneficio</dt><dd>${pf}</dd></div>` +
      `<div><dt>Tiempo en el mercado</dt><dd>${fmtNum(s.exposurePct, 0)} %</dd></div>` +
      `</dl>` +
      `<div class="reading">` +
      `<p>${beat ? 'En este periodo la estrategia rindió más que comprar y mantener.' : 'En este periodo, comprar y mantener habría rendido más que la estrategia.'}</p>` +
      (lowSample ? `<p>Con solo ${s.trades} operaciones el resultado depende mucho de la suerte: no lo tomes como prueba de nada.</p>` : '') +
      `<p>Un buen resultado pasado no garantiza uno futuro. Si cambias los parámetros hasta que la simulación salga bien, estarás ajustando la estrategia al pasado.</p>` +
      `</div>` +
      `<div class="chart chart--small" id="eq-chart" aria-label="Evolución del capital: estrategia frente a comprar y mantener"></div>` +
      `<div class="legend"><span><i style="background:${ChartView.palette().accent}"></i>Estrategia</span><span><i style="background:${ChartView.palette().band}"></i>Comprar y mantener</span><span>Capital inicial = 100</span></div>`;

    equityChart = new ChartView.EquityChart($('eq-chart'));
    equityChart.show(res);
    if (priceChart) priceChart.setMarkers(res.trades);
  }

  function clearBacktest() {
    state.backtest = null;
    destroyEquity();
    $('bt-out').innerHTML = '';
    if (priceChart) priceChart.setMarkers([]);
  }

  // ───────────────────────── Pintado: estado, avisos y todo ─────────────────────────

  function renderStatus() {
    const dot = $('status-dot');
    const text = $('status-text');
    const c = state.connection;
    const left = Math.max(0, Math.round((state.nextAt - Date.now()) / 1000));
    if (isServer()) {
      const a = state.analysis[state.selected];
      const sec = MarketData.INTERVAL_SEC[settings.interval];
      if (state.refreshing) {
        dot.dataset.state = 'live';
        text.textContent = 'Actualizando…';
      } else if (c.state === 'error') {
        dot.dataset.state = 'error';
        text.textContent = `Sin conexión con el servidor. Reintentando en ${left} s.`;
      } else if (isDemo()) {
        dot.dataset.state = 'demo';
        text.textContent = 'El servidor usa datos simulados.';
      } else {
        dot.dataset.state = 'live';
        text.textContent = a ? `Conectado al servidor. Última vela analizada hace ${ago((a.time + sec) * 1000).replace('hace ', '')}.` : 'Conectado al servidor. Esperando el primer análisis…';
      }
      return;
    }
    if (state.refreshing) {
      dot.dataset.state = settings.demo ? 'demo' : c.state === 'error' ? 'error' : 'live';
      text.textContent = 'Actualizando…';
    } else if (c.state === 'error') {
      dot.dataset.state = 'error';
      text.textContent = `Sin conexión con Binance. Reintentando en ${left} s.`;
    } else if (settings.demo) {
      dot.dataset.state = 'demo';
      text.textContent = `Datos de demostración (simulados). Próxima actualización en ${left} s.`;
    } else if (c.state === 'live') {
      dot.dataset.state = 'live';
      text.textContent = `Datos en vivo de Binance, actualizados ${ago(state.lastOk)}. Próxima actualización en ${left} s.`;
    } else {
      dot.dataset.state = 'idle';
      text.textContent = 'Conectando…';
    }
  }

  function renderBanner() {
    const el = $('banner');
    const c = state.connection;
    if (isServer()) {
      const lc = state.server && state.server.lastCycle;
      const list = (items) => (items && items.length ? `<p class="notice__details">${items.map(esc).join('<br>')}</p>` : '');
      if (c.state === 'error') {
        el.hidden = false;
        el.innerHTML =
          `<div class="notice notice--error"><p class="notice__text"><strong>No se pudo conectar con el servidor.</strong> Se muestran los últimos datos recibidos, que pueden estar desactualizados.</p>` +
          `<div class="notice__actions"><button class="btn" type="button" id="banner-retry">Reintentar</button></div>${list(c.details)}</div>`;
      } else if (isDemo()) {
        el.hidden = false;
        el.innerHTML = `<div class="notice"><p class="notice__text"><strong>El servidor usa precios simulados.</strong> Sirven para probar, pero no reflejan el mercado real. No operes con estas señales.</p></div>`;
      } else if (lc && lc.failed > 0) {
        el.hidden = false;
        el.innerHTML =
          `<div class="notice notice--error"><p class="notice__text"><strong>El servidor tiene problemas para obtener datos de mercado.</strong> Las señales pueden estar desactualizadas.</p>${list(lc.errors)}</div>`;
      } else {
        el.hidden = true;
        el.innerHTML = '';
      }
      return;
    }
    if (settings.demo) {
      el.hidden = false;
      el.innerHTML =
        `<div class="notice"><p class="notice__text"><strong>Estás viendo precios simulados.</strong> Sirven para probar la app, pero no reflejan el mercado real. No operes con estas señales.</p>` +
        `<div class="notice__actions"><button class="btn" type="button" id="banner-live">Usar datos reales</button></div></div>`;
      return;
    }
    if (c.state === 'error') {
      const hasData = Object.keys(state.candles).length > 0;
      const details = c.details && c.details.length ? `<p class="notice__details">${c.details.map(esc).join('<br>')}</p>` : '';
      el.hidden = false;
      el.innerHTML =
        `<div class="notice notice--error"><p class="notice__text"><strong>No se pudo conectar con Binance desde este navegador o red.</strong> ` +
        `${hasData ? 'Se muestran los últimos datos recibidos, que pueden estar desactualizados. ' : ''}Puede estar bloqueado en tu país o por tu conexión.</p>` +
        `<div class="notice__actions"><button class="btn" type="button" id="banner-retry">Reintentar</button>` +
        `<button class="btn" type="button" id="banner-demo">Ver con datos simulados</button></div>${details}</div>`;
      return;
    }
    el.hidden = true;
    el.innerHTML = '';
  }

  function renderLog() {
    const el = $('log');
    if (!state.log.length) {
      el.innerHTML =
        '<li class="empty">Todavía no hay avisos. Cuando un par pase a Entrar, o una entrada pierda fuerza, aparecerá aquí.</li>';
      return;
    }
    el.innerHTML = state.log
      .map(
        (e) =>
          `<li class="log__item" data-signal="${esc(e.signal)}"><span class="log__icon">${ICON[e.signal] || ''}</span>` +
          `<span><span class="log__title">${esc(e.title)}</span><br><span class="log__body">${esc(e.body)}</span></span>` +
          `<span class="log__time">${ago(e.t)}</span></li>`
      )
      .join('');
  }

  function renderInputs() {
    $('capital').value = settings.capital;
    $('risk').value = settings.riskPct;
    $('risk-max').value = account.maxOpenRiskPct;
    $('fee').value = account.feePct;
    $('btn-logout').hidden = !(state.server && state.server.auth);
    $('opt-ma').checked = settings.view.ma;
    $('opt-bb').checked = settings.view.bb;
    document.body.dataset.source = state.source;
    const allowed = isServer() && state.server ? state.server.config.intervals : null;
    document.querySelectorAll('#tf [data-tf]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.tf === settings.interval));
      b.hidden = !!allowed && !allowed.includes(b.dataset.tf); // en modo servidor, solo las temporalidades que vigila
    });
  }

  function renderAll() {
    renderStatus();
    renderBanner();
    renderBoard();
    renderHero();
    renderModels();
    renderFactors();
    checkPositions();
    renderAccount();
    renderPlan();
    renderChart();
    renderLog();
  }

  // ───────────────────────── Ajustes (diálogo) ─────────────────────────

  function renderSettingsDialog() {
    const grid = $('symbol-grid');
    const all = [...new Set([...POPULAR, ...settings.symbols])];
    grid.innerHTML = all
      .map(
        (s) =>
          `<label class="check"><input type="checkbox" data-sym="${esc(s)}" ${settings.symbols.includes(s) ? 'checked' : ''}> ${esc(pretty(s))}</label>`
      )
      .join('');
    $('p-enter').value = settings.params.enterScore;
    $('p-stop').value = settings.params.atrStop;
    $('p-target').value = settings.params.atrTarget;
    $('p-rr').textContent = `Relación riesgo/beneficio: 1 a ${fmtNum(settings.params.atrTarget / settings.params.atrStop, 1)}.`;
    $('a-sound').checked = settings.alerts.sound;
    $('a-avoid').checked = settings.alerts.avoid;
    $('d-demo').checked = settings.demo;
    renderModelList();
  }

  function setSymbols(list) {
    settings.symbols = [...new Set(list)].slice(0, MAX_SYMBOLS);
    if (!settings.symbols.length) settings.symbols = [DEFAULT_SETTINGS.symbols[0]];
    if (!settings.symbols.includes(state.selected)) {
      state.selected = settings.symbols[0];
      settings.selected = state.selected;
      clearBacktest();
    }
    for (const k of Object.keys(state.candles)) if (!settings.symbols.includes(k)) delete state.candles[k];
    for (const k of Object.keys(state.analysis)) if (!settings.symbols.includes(k)) delete state.analysis[k];
    for (const k of Object.keys(state.errors)) if (!settings.symbols.includes(k)) delete state.errors[k];
    saveSettings();
    renderSettingsDialog();
    renderBoard();
    renderHero();
    state.generation++;
    state.refreshing = false;
    refresh({ full: false });
  }

  function renderModelList() {
    const r = settings.models.rules;
    const rows = [
      `<div class="mrow"><label class="check"><input type="checkbox" data-model-enable="rules" ${r.enabled ? 'checked' : ''}> <span class="mrow__title">Reglas de tendencia<span class="mrow__sub">incluido en la app</span></span></label>` +
        `<label class="mrow__w">Peso <input type="number" min="0" max="5" step="0.5" value="${r.weight}" data-model-weight="rules"></label></div>`,
      ...customModels.map((m) => {
        const st = settings.models.local[m.id] || { enabled: true, weight: m.defaultWeight ?? 1 };
        return (
          `<div class="mrow"><label class="check"><input type="checkbox" data-model-enable="${esc(m.id)}" ${st.enabled ? 'checked' : ''}> ` +
          `<span class="mrow__title">${esc(m.name || m.id)}<span class="mrow__sub">local, versión ${esc(m.version || '1')}${esc(intervalsText(m))}</span></span></label>` +
          `<label class="mrow__w">Peso <input type="number" min="0" max="5" step="0.5" value="${st.weight}" data-model-weight="${esc(m.id)}"></label></div>`
        );
      }),
      ...settings.models.remote.map(
        (m) =>
          `<div class="mrow"><div class="mrow__main"><label class="check"><input type="checkbox" data-model-enable="${esc(m.id)}" ${m.enabled ? 'checked' : ''}> <span class="mrow__title">${esc(m.name)}<span class="mrow__sub">remoto, versión ${esc(m.version)}${esc(intervalsText(m))}</span></span></label>` +
          `<span class="mrow__url">${esc(m.url)}</span><span class="mrow__status" data-model-status="${esc(m.id)}" role="status"></span></div>` +
          `<label class="mrow__w">Peso <input type="number" min="0" max="5" step="0.5" value="${m.weight}" data-model-weight="${esc(m.id)}"></label>` +
          `<div class="mrow__btns"><button class="btn btn--small" type="button" data-model-test="${esc(m.id)}">Probar</button>` +
          `<button class="btn btn--small btn--quiet" type="button" data-model-remove="${esc(m.id)}">Quitar</button></div></div>`
      ),
    ];
    $('model-list').innerHTML = rows.join('');
  }

  function modelsChanged() {
    saveSettings();
    buildRegistry();
    renderModelList();
    reanalyzeSilently();
  }

  async function addModel() {
    const msg = $('model-msg');
    const url = $('model-url').value.trim();
    const typed = $('model-name').value.trim();
    if (!/^https?:\/\/[^\s]+$/i.test(url)) {
      msg.textContent = 'La dirección debe empezar por http:// o https://, por ejemplo http://localhost:8765.';
      return;
    }
    if (settings.models.remote.length >= 8) {
      msg.textContent = 'Puedes añadir hasta 8 modelos remotos.';
      return;
    }
    if (settings.models.remote.some((m) => m.url.replace(/\/+$/, '') === url.replace(/\/+$/, ''))) {
      msg.textContent = 'Ese modelo ya está añadido.';
      return;
    }
    msg.textContent = 'Comprobando conexión…';
    const probe = Models.remoteModel({ id: 'probe', url });
    try {
      const h = await probe.health();
      if (h && h.contract !== undefined && h.contract !== Models.CONTRACT) {
        msg.textContent = `El modelo usa la versión ${h.contract} del contrato y esta app usa la ${Models.CONTRACT}.`;
        return;
      }
      if (h && h.featuresVersion !== undefined && h.featuresVersion !== window.Features.VERSION) {
        msg.textContent = `El modelo se entrenó con la versión ${h.featuresVersion} de las features y esta app calcula la ${window.Features.VERSION}. Reentrénalo o actualiza la app.`;
        return;
      }
      const name = (typed || (h && h.name) || 'Modelo remoto').slice(0, 40);
      settings.models.remote.push({
        id: `r-${Date.now().toString(36)}`,
        name,
        url: url.replace(/\/+$/, ''),
        version: String((h && h.version) || 'remoto').slice(0, 20),
        intervals: Models.normalizeIntervals(h && h.intervals),
        weight: 1,
        enabled: true,
      });
      $('model-name').value = '';
      $('model-url').value = '';
      msg.textContent = `Añadido: ${name}.`;
      modelsChanged();
    } catch (e) {
      msg.textContent = `No se pudo conectar (${e.code === 'timeout' ? 'tiempo agotado' : e.message}). Comprueba que el servidor está en marcha y que permite peticiones desde esta página (CORS).`;
    }
  }

  async function testModel(id) {
    const m = settings.models.remote.find((x) => x.id === id);
    const out = document.querySelector(`[data-model-status="${id}"]`);
    if (!m || !out) return;
    out.textContent = 'Comprobando…';
    try {
      const h = await Models.remoteModel({ id: m.id, url: m.url }).health();
      out.textContent = `Conectado: ${h.name || 'sin nombre'}${h.version ? `, versión ${h.version}` : ''}.`;
    } catch (e) {
      out.textContent = `Sin conexión: ${e.code === 'timeout' ? 'tiempo agotado' : e.message}.`;
    }
  }

  function applyParams() {
    settings.params.enterScore = num($('p-enter').value, 20, 90, DEFAULT_SETTINGS.params.enterScore);
    settings.params.atrStop = num($('p-stop').value, 0.5, 5, DEFAULT_SETTINGS.params.atrStop);
    settings.params.atrTarget = num($('p-target').value, 1, 10, DEFAULT_SETTINGS.params.atrTarget);
    saveSettings();
    $('p-rr').textContent = `Relación riesgo/beneficio: 1 a ${fmtNum(settings.params.atrTarget / settings.params.atrStop, 1)}.`;
    reanalyzeSilently();
  }

  function setMode(demo) {
    if (settings.demo === demo) return;
    settings.demo = demo;
    saveSettings();
    resetData();
    $('d-demo').checked = demo;
    refresh({ full: true });
    renderAll();
  }

  function resetData() {
    state.generation++;
    state.refreshing = false;
    state.candles = {};
    state.analysis = {};
    state.errors = {};
    state.alertState = {};
    state.live = {};
    state.connection = { state: 'idle', details: [] };
    clearBacktest();
  }

  // ───────────────────────── Eventos ─────────────────────────

  function select(sym) {
    if (!sym || sym === state.selected) return;
    state.selected = sym;
    settings.selected = sym;
    saveSettings();
    clearBacktest();
    renderBoard();
    renderHero();
    renderModels();
    renderFactors();
    renderPlan();
    renderChart();
    if (isServer()) {
      loadServerCandles(sym, state.generation)
        .then(() => {
          if (state.selected === sym) {
            renderChart();
            renderPlan();
          }
        })
        .catch(() => {});
    }
    if (window.matchMedia('(max-width: 960px)').matches) {
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      $('detail').scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    }
  }

  function bind() {
    $('rows').addEventListener('click', (ev) => {
      const rm = ev.target.closest('[data-remove]');
      if (rm) {
        ev.stopPropagation();
        setSymbols(settings.symbols.filter((s) => s !== rm.dataset.remove));
        return;
      }
      const row = ev.target.closest('[data-symbol]');
      if (row) select(row.dataset.symbol);
    });

    $('tf').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-tf]');
      if (!b || b.dataset.tf === settings.interval) return;
      settings.interval = b.dataset.tf;
      saveSettings();
      resetData();
      renderInputs();
      renderAll();
      refresh({ full: true });
    });

    $('btn-alerts').addEventListener('click', () => (settings.alerts.enabled ? disableAlerts() : enableAlerts()));
    $('btn-settings').addEventListener('click', () => {
      renderSettingsDialog();
      $('settings').showModal();
    });
    $('settings-close').addEventListener('click', () => $('settings').close());
    $('settings').addEventListener('click', (ev) => {
      if (ev.target === $('settings')) $('settings').close();
    });

    $('capital').addEventListener('input', () => {
      settings.capital = num($('capital').value, 1, 1e9, settings.capital);
      saveSettings();
      renderAccount();
      renderPlan();
    });
    $('risk').addEventListener('input', () => {
      settings.riskPct = num($('risk').value, 0.1, 10, settings.riskPct);
      saveSettings();
      renderPlan();
    });
    $('risk-max').addEventListener('input', () => {
      account.maxOpenRiskPct = num($('risk-max').value, 0.5, 100, account.maxOpenRiskPct);
      saveAccount();
      renderAccount();
      renderPlan();
    });
    $('fee').addEventListener('input', () => {
      account.feePct = num($('fee').value, 0, 2, account.feePct);
      saveAccount();
      renderPlan();
    });
    bindAccount();

    $('opt-ma').addEventListener('change', () => {
      settings.view.ma = $('opt-ma').checked;
      saveSettings();
      if (priceChart) priceChart.setView(settings.view);
      renderLegend();
    });
    $('opt-bb').addEventListener('change', () => {
      settings.view.bb = $('opt-bb').checked;
      saveSettings();
      if (priceChart) priceChart.setView(settings.view);
      renderLegend();
    });

    $('bt-run').addEventListener('click', runBacktest);
    $('log-clear').addEventListener('click', () => {
      state.log = [];
      store.set(LOG_KEY, state.log);
      renderLog();
    });

    // Banner (se redibuja, así que se delega)
    $('banner').addEventListener('click', (ev) => {
      const id = ev.target.id;
      if (id === 'banner-live') setMode(false);
      else if (id === 'banner-demo') setMode(true);
      else if (id === 'banner-retry') {
        state.nextAt = 0;
        refresh({ full: true });
      }
    });

    // Ajustes
    $('symbol-grid').addEventListener('change', (ev) => {
      const sym = ev.target.dataset.sym;
      if (!sym) return;
      const next = ev.target.checked ? [...settings.symbols, sym] : settings.symbols.filter((s) => s !== sym);
      setSymbols(next);
    });
    const addSymbol = () => {
      const raw = $('symbol-add').value.trim().toUpperCase().replace(/[/\-\s]/g, '');
      const msg = $('symbol-msg');
      if (!MarketData.SYMBOL_RE.test(raw)) {
        msg.textContent = 'Escribe el par sin separadores, por ejemplo AVAXUSDT.';
        return;
      }
      if (settings.symbols.includes(raw)) {
        msg.textContent = 'Ese par ya está en la lista.';
        return;
      }
      if (settings.symbols.length >= MAX_SYMBOLS) {
        msg.textContent = `Puedes vigilar hasta ${MAX_SYMBOLS} pares.`;
        return;
      }
      msg.textContent = '';
      $('symbol-add').value = '';
      setSymbols([...settings.symbols, raw]);
    };
    $('symbol-add-btn').addEventListener('click', addSymbol);
    $('symbol-add').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') addSymbol();
    });

    ['p-enter', 'p-stop', 'p-target'].forEach((id) => $(id).addEventListener('change', applyParams));
    $('p-reset').addEventListener('click', () => {
      settings.params = { ...DEFAULT_SETTINGS.params };
      saveSettings();
      renderSettingsDialog();
      reanalyzeSilently();
    });

    $('a-sound').addEventListener('change', () => {
      settings.alerts.sound = $('a-sound').checked;
      saveSettings();
    });
    $('a-avoid').addEventListener('change', () => {
      settings.alerts.avoid = $('a-avoid').checked;
      saveSettings();
    });
    $('a-test').addEventListener('click', testAlert);
    $('d-demo').addEventListener('change', () => setMode($('d-demo').checked));

    // Modelos
    $('models-manage').addEventListener('click', () => {
      renderSettingsDialog();
      $('settings').showModal();
      $('model-list').scrollIntoView({ block: 'center' });
    });
    $('model-add').addEventListener('click', addModel);
    $('model-url').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') addModel();
    });
    $('model-list').addEventListener('change', (ev) => {
      const en = ev.target.dataset.modelEnable;
      const wt = ev.target.dataset.modelWeight;
      const target = (id) => {
        if (id === 'rules') return settings.models.rules;
        const remote = settings.models.remote.find((m) => m.id === id);
        if (remote) return remote;
        const custom = customModels.find((m) => m.id === id);
        if (!custom) return null;
        return (settings.models.local[id] = settings.models.local[id] || { enabled: true, weight: custom.defaultWeight ?? 1 });
      };
      if (en) {
        const t = target(en);
        if (t) t.enabled = ev.target.checked;
      } else if (wt) {
        const t = target(wt);
        if (t) t.weight = num(ev.target.value, 0, 5, 1);
      } else return;
      modelsChanged();
    });
    $('model-list').addEventListener('click', (ev) => {
      const rm = ev.target.dataset.modelRemove;
      const test = ev.target.dataset.modelTest;
      if (rm) {
        settings.models.remote = settings.models.remote.filter((m) => m.id !== rm);
        modelsChanged();
      } else if (test) testModel(test);
    });

    // Primera interacción: permite crear el audio si los avisos ya estaban activados.
    const unlock = () => {
      if (settings.alerts.enabled) ensureAudio();
    };
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        state.unread = 0;
        document.title = 'Radar de trading';
        if (Date.now() >= state.nextAt) refresh();
      }
    });

    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const retheme = () => {
      if (priceChart) priceChart.setTheme();
      if (equityChart) equityChart.setTheme();
      renderLegend();
    };
    if (mq.addEventListener) mq.addEventListener('change', retheme);
  }

  // ───────────────────────── Arranque ─────────────────────────

  function tick() {
    renderStatus();
    document.querySelectorAll('.log__time').forEach((el, i) => {
      if (state.log[i]) el.textContent = ago(state.log[i].t);
    });
    if (!state.refreshing && state.nextAt && Date.now() >= state.nextAt && !document.hidden) refresh();
  }

  async function init() {
    renderInputs();
    renderAlertsButton();
    renderAll();
    bind();
    if (await detectServer()) renderInputs();
    refresh({ full: true });
    setInterval(tick, 1000);
  }

  /**
   * Punto de enganche para modelos locales en JavaScript (ver docs/MODELOS.md y js/local-models.js).
   * El modelo sigue el contrato de js/models.js; su peso y activación se gestionan en Ajustes.
   */
  window.Radar = {
    Strategy,
    Features: window.Features,
    Models,
    registerModel(model, opts = {}) {
      if (!model || !MODEL_ID_RE.test(model.id || '') || typeof model.predict !== 'function') {
        throw new Error('Un modelo necesita un id (minúsculas, números y guiones) y una función predict()');
      }
      if (model.id === 'rules' || settings.models.remote.some((r) => r.id === model.id)) throw new Error(`El id "${model.id}" ya está en uso`);
      model.kind = 'local';
      model.defaultWeight = opts.weight ?? 1;
      const i = customModels.findIndex((m) => m.id === model.id);
      if (i >= 0) customModels[i] = model;
      else customModels.push(model);
      buildRegistry();
      reanalyzeSilently();
    },
  };

  init();
})();
