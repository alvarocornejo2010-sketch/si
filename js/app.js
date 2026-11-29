/* Radar de trading — interfaz y orquestación. */
(function () {
  'use strict';

  const { Strategy, MarketData, ChartView, Models, Dex, Paper, Account, Copy } = window;

  // ───────────────────────── Constantes ─────────────────────────

  const REFRESH_MS = 30000;
  const CANDLES_FULL = 1000;
  const CANDLES_MAX = 1200;
  const MAX_SYMBOLS = 30;
  const MAX_DEX = 30;
  const DEX_CANDLE_BUDGET = 6; // velas de GeckoTerminal por actualización (su límite gratuito es de ~30 consultas por minuto)
  const MAX_LOG = 50;
  const STORE_KEY = 'radar-trading:v1';
  const LOG_KEY = 'radar-trading:log:v1';
  const PAPER_KEY = 'radar-trading:paper:v1';
  const COPY_KEY = 'radar-trading:copy:v1';
  const COPY_EVERY_MS = 45000;
  const MAX_WALLETS = 15;

  const TF_LABEL = { '15m': '15 min', '1h': '1 h', '4h': '4 h', '1d': '1 día' };
  const WORD = { ENTRAR: 'Entrar', ESPERAR: 'Esperar', EVITAR: 'Evitar' };
  const POPULAR = [
    'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'ADAUSDT', 'DOGEUSDT', 'LINKUSDT', 'AVAXUSDT', 'SUIUSDT',
    // memecoins que también cotizan en Binance al contado
    'PEPEUSDT', 'SHIBUSDT', 'BONKUSDT', 'WIFUSDT', 'FLOKIUSDT', 'PENGUUSDT', 'TRUMPUSDT', 'PNUTUSDT',
    'LTCUSDT', 'DOTUSDT', 'TRXUSDT', 'NEARUSDT', 'ATOMUSDT', 'BOMEUSDT',
  ];
  const DEFAULT_SETTINGS = {
    symbols: POPULAR.slice(0, 18),
    dex: Dex.DEFAULT_TOKENS.map((t) => ({ mint: t.mint, symbol: t.symbol })),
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
    if (p > 0 && p < 0.01) {
      // monedas de fracciones de céntimo (PEPE, BONK…): cuatro cifras significativas
      const k = `sig-${p < 1e-6 ? 'xs' : 's'}`;
      if (!nfCache.has(k)) nfCache.set(k, new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4, minimumSignificantDigits: 4 }));
      return nfCache.get(k).format(p);
    }
    const d = p >= 100 ? 2 : p >= 1 ? 3 : p >= 0.1 ? 4 : 5;
    return nf(d, d).format(p);
  }
  /** Dinero en dólares, compacto para cifras grandes (liquidez, capitalización). */
  function fmtUsd(v, compact = false) {
    if (!Number.isFinite(v)) return '–';
    if (compact && Math.abs(v) >= 1e4) {
      const k = 'usd-compact';
      if (!nfCache.has(k)) nfCache.set(k, new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }));
      return `$${nfCache.get(k).format(v)}`;
    }
    return `$${nf(2, 2).format(v)}`;
  }
  const money = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + fmtUsd(Math.abs(v));
  const fmtNum = (v, d = 2) => (Number.isFinite(v) ? nf(d, d).format(v) : '–');
  const fmtPct = (v, d = 1) => (Number.isFinite(v) ? `${v > 0 ? '+' : v < 0 ? '−' : ''}${nf(d, d).format(Math.abs(v))} %` : '–');
  const fmtSigned = (v) => (v > 0 ? `+${v}` : v < 0 ? `−${Math.abs(v)}` : '0');
  function fmtQty(q) {
    const d = q >= 100 ? 2 : q >= 1 ? 4 : 6;
    if (q >= 1e6) return nf(0, 0).format(q);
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
    if (Dex.isKey(sym)) return `${dexSymbol(sym)}/USD`;
    const m = /^(.+?)(USDT|USDC|FDUSD|BUSD|EUR|BTC|ETH|BNB|USD)$/.exec(sym);
    return m ? `${m[1]}/${m[2]}` : sym;
  }
  /** Símbolo de una memecoin: el que da DexScreener o, mientras carga, el guardado. */
  function dexSymbol(key) {
    const mint = Dex.mintOf(key);
    const meta = state.dexMeta[mint];
    if (meta) return meta.symbol;
    const t = settings.dex.find((x) => x.mint === mint);
    return t ? t.symbol : `${mint.slice(0, 4)}…`;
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
      dex: Array.isArray(saved.dex)
        ? saved.dex.filter((t) => t && Dex.MINT_RE.test(t.mint)).map((t) => ({ mint: t.mint, symbol: String(t.symbol || '?').slice(0, 20) }))
        : d.dex.map((t) => ({ ...t })),
      selected: typeof saved.selected === 'string' ? saved.selected : d.selected,
    };
    s.symbols = [...new Set(s.symbols)].slice(0, MAX_SYMBOLS);
    s.dex = s.dex.filter((t, i, arr) => arr.findIndex((x) => x.mint === t.mint) === i).slice(0, MAX_DEX);
    if (!s.symbols.length) s.symbols = d.symbols.slice();
    if (!s.symbols.includes(s.selected) && !s.dex.some((t) => Dex.keyOf(t.mint) === s.selected)) s.selected = s.symbols[0];
    return s;
  }

  const settings = loadSettings();
  const saveSettings = () => store.set(STORE_KEY, settings);

  // Cartera de dinero ficticio. Se guarda solo en este navegador.
  let paper = Paper.sanitize(store.get(PAPER_KEY));
  const savePaper = () => store.set(PAPER_KEY, paper);

  const dexKeys = () => settings.dex.map((t) => Dex.keyOf(t.mint));
  /** Todas las monedas de la lista: las de Binance y las memecoins de Solana. */
  const allSymbols = () => [...settings.symbols, ...dexKeys()];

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
    if (Dex.isKey(sym)) {
      const meta = state.dexMeta[Dex.mintOf(sym)];
      if (meta) return meta.priceUsd;
    }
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
    posSignal: {}, // símbolo con operación abierta -> situación de la señal en la comprobación anterior
    planSize: null, // última operación sugerida en el plan
    dexMeta: {}, // contrato -> precio, liquidez y par principal (DexScreener)
    dexCandlesAt: {}, // clave -> cuándo se descargaron sus velas
    ticketFor: null, // moneda para la que se rellenó la ficha de compra
    dexResults: [], // resultados de la última búsqueda
    dexLoaded: false, // en modo servidor: ¿ya se descargaron las velas de las memecoins?
  };

  // ───────────────────────── Datos ─────────────────────────

  /** Precio de todas las memecoins de la lista (y de las que tengan operaciones abiertas) y velas de las que toquen. */
  async function refreshDex({ full = false, generation }) {
    const keys = [...new Set([...dexKeys(), ...paper.trades.filter((t) => t.status === 'open' && t.kind === 'dex').map((t) => t.key)])];
    if (!keys.length) return;
    const nowMs = Date.now();
    if (settings.demo && !isServer()) {
      for (const k of keys) {
        const cs = MarketData.demoKlines(k, settings.interval, CANDLES_FULL);
        state.candles[k] = cs;
        const mint = Dex.mintOf(k);
        const t = settings.dex.find((x) => x.mint === mint) || { symbol: mint.slice(0, 4) };
        state.dexMeta[mint] = { mint, symbol: t.symbol, name: t.symbol, priceUsd: cs[cs.length - 1].close, liquidityUsd: 2_000_000, change24: null, pairAddress: null, url: null, marketCap: null, createdAt: null, demo: true };
        delete state.errors[k];
      }
      return;
    }
    let meta;
    try {
      meta = await Dex.fetchTokens(keys.map(Dex.mintOf));
    } catch (e) {
      if (generation !== state.generation) return;
      for (const k of keys) if (!state.dexMeta[Dex.mintOf(k)]) state.errors[k] = { msg: `Sin datos de DexScreener: ${e.message}.`, removable: false };
      return;
    }
    if (generation !== state.generation) return;
    for (const k of keys) {
      const mint = Dex.mintOf(k);
      if (meta[mint]) {
        state.dexMeta[mint] = meta[mint];
        delete state.errors[k];
        const saved = settings.dex.find((x) => x.mint === mint);
        if (saved && saved.symbol !== meta[mint].symbol) {
          saved.symbol = meta[mint].symbol;
          saveSettings();
        }
      } else if (!state.dexMeta[mint]) {
        state.errors[k] = { msg: 'No aparece en DexScreener: comprueba el contrato.', removable: true };
      }
    }
    // Velas: la seleccionada primero; se vuelven a pedir solo cuando debería haber una vela nueva.
    const sec = MarketData.INTERVAL_SEC[settings.interval];
    const due = keys
      .filter((k) => {
        const m = state.dexMeta[Dex.mintOf(k)];
        if (!m || !m.pairAddress) return false;
        const cs = state.candles[k];
        if (full || !cs || !cs.length) return true;
        const last = cs[cs.length - 1];
        return nowMs >= (last.time + sec) * 1000 + 20000 && nowMs - (state.dexCandlesAt[k] || 0) > 60000;
      })
      .sort((a, b) => (b === state.selected) - (a === state.selected))
      .slice(0, DEX_CANDLE_BUDGET);
    await Promise.allSettled(
      due.map(async (k) => {
        const cs = await Dex.fetchCandles(state.dexMeta[Dex.mintOf(k)].pairAddress, settings.interval, CANDLES_FULL);
        if (generation !== state.generation) return;
        state.candles[k] = cs;
        state.dexCandlesAt[k] = Date.now();
      })
    );
    // La vela en curso se mueve con el precio en vivo, para que el gráfico y los stops no esperen a la siguiente descarga.
    for (const k of keys) {
      const cs = state.candles[k];
      const m = state.dexMeta[Dex.mintOf(k)];
      if (!cs || !cs.length || !m) continue;
      const last = cs[cs.length - 1];
      if (!last.closed) {
        last.close = m.priceUsd;
        last.high = Math.max(last.high, m.priceUsd);
        last.low = Math.min(last.low, m.priceUsd);
      }
    }
  }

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
    await refreshDex({ full, generation });
    if (generation !== state.generation) return;
    await analyzeAll({ withAlerts: true, generation });
    renderAll();
  }

  /**
   * Analiza todos los pares con los modelos activos. Es asíncrono porque un modelo puede ser
   * remoto. Solo se aplica el resultado de la llamada más reciente.
   */
  async function analyzeAll({ withAlerts, generation, symbols: only }) {
    const seq = ++state.analysisSeq;
    const symbols = (only || allSymbols()).filter((sym) => state.candles[sym]);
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

  /** En modo servidor, el servidor analiza Binance; las memecoins se analizan aquí. */
  async function refreshDexInServerMode(generation, full) {
    await refreshDex({ full, generation });
    if (generation !== state.generation) return;
    await analyzeAll({ withAlerts: true, generation, symbols: dexKeys() });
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
    if (!allSymbols().includes(state.selected)) {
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
    for (const k of Object.keys(state.analysis)) if (!allSymbols().includes(k)) delete state.analysis[k];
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
      await Promise.allSettled([
        Dex.isKey(state.selected) ? null : loadServerCandles(state.selected, generation),
        loadServerAlerts(generation),
        refreshDexInServerMode(generation, !state.dexLoaded).then(() => (state.dexLoaded = true)),
      ]);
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
    if (Dex.isKey(sym)) {
      const m = state.dexMeta[Dex.mintOf(sym)];
      if (m && m.change24 !== null) return m.change24;
    }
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
      const waitWord = livePrice != null ? 'Analizando…' : isServer() && !Dex.isKey(sym) ? 'Esperando análisis' : 'Cargando…';
      return (
        `<li><button class="row" type="button" data-symbol="${esc(sym)}" aria-pressed="${selected}">` +
        `<span class="row__icon"></span><span class="row__name">${name}<span class="row__word">${waitWord}</span></span><span class="row__price">${livePrice != null ? fmtPrice(livePrice) : '–'}</span>` +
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
        `<span class="row__price">${fmtPrice(price)}</span><span class="row__msg">${Dex.isKey(sym) ? 'Poca historia para analizarla; puedes operar igual.' : 'Hacen falta unas 200 velas para analizar este par.'}</span></button></li>`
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
    const dk = dexKeys();
    $('rows').innerHTML =
      `<li class="rows__group">Binance${isServer() ? ' · analizadas por el servidor' : ''}</li>` +
      settings.symbols.map(rowHTML).join('') +
      (dk.length ? '<li class="rows__group">Memecoins de Solana (DEX)</li>' + dk.map(rowHTML).join('') : '');
    state.flash.clear();
    if (focused) {
      const el = $('rows').querySelector(`[data-symbol="${focused}"]`);
      if (el) el.focus({ preventScroll: true });
    }
  }

  // ───────────────────────── Pintado: detalle ─────────────────────────

  function renderHero() {
    renderHeroMain();
    if (Dex.isKey(state.selected)) $('hero').insertAdjacentHTML('beforeend', dexInfoHTML(state.selected));
  }

  function renderHeroMain() {
    const sym = state.selected;
    const a = state.analysis[sym];
    const livePrice = priceOf(sym);
    const demoData = isDemoData(sym);
    const demoTag = demoData ? '<span class="tag">Datos simulados</span>' : '';
    if (livePrice == null || !a) {
      const err = state.errors[sym];
      const msg = err ? err.msg : livePrice != null ? 'Analizando las velas…' : isServer() && !Dex.isKey(sym) ? 'El servidor aún no ha analizado este par. Se actualizará solo.' : 'Cargando el precio…';
      $('hero').innerHTML =
        `<div class="decision"><div class="decision__top"><h2 class="decision__pair">${esc(pretty(sym))}</h2>` +
        (livePrice != null ? `<span class="decision__price">${fmtPrice(livePrice)}</span>` : '') +
        `</div><p class="decision__why">${esc(msg)}</p></div>`;
      return;
    }
    const price = livePrice;
    const chg = change24(sym);
    const chgCls = chg > 0 ? ' decision__chg--up' : chg < 0 ? ' decision__chg--down' : '';
    if (a.insufficient) {
      $('hero').innerHTML =
        `<div class="decision"><div class="decision__top"><h2 class="decision__pair">${esc(pretty(sym))}</h2>` +
        `<span class="decision__price">${fmtPrice(price)}</span>${demoTag}</div>` +
        `<p class="decision__why">${Dex.isKey(sym) ? 'Esta moneda tiene muy poca historia para que la estrategia la analice (hacen falta unas 200 velas). Puedes simular una compra igualmente.' : 'Este par tiene muy pocas velas para analizarlo con fiabilidad (hacen falta unas 200).'}</p></div>`;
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

  const kindOf = (sym) => (Dex.isKey(sym) ? 'dex' : 'binance');
  // Las memecoins vienen siempre de DexScreener; solo son simuladas en el modo demo local.
  const isDemoData = (sym) => (Dex.isKey(sym) ? settings.demo && !isServer() : isDemo());
  const liqOf = (sym) => {
    const m = Dex.isKey(sym) ? state.dexMeta[Dex.mintOf(sym)] : null;
    return m ? m.liquidityUsd : null;
  };
  const parseNum = (v) => {
    const t = String(v ?? '').trim().replace(',', '.');
    if (t === '') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : NaN;
  };

  /** Coste de entrar y salir al mismo precio (comisiones y deslizamiento), en tanto por uno. */
  function roundTripCost(kind, amount, price, liq) {
    const b = Paper.buyFill({ kind, amount, price, liquidityUsd: liq });
    return 1 - Paper.sellFill({ kind, qty: b.qty, price, liquidityUsd: liq }).net / amount;
  }

  /** Cantidad para arriesgar `riskPct` de la cartera con el stop indicado (sin stop, se cuenta todo como riesgo). */
  function suggestedAmount(kind, price, liq, stopPct) {
    const sum = Paper.summary(paper);
    const riskUsd = (sum.equity * settings.riskPct) / 100;
    let amount = riskUsd;
    if (stopPct > 0) {
      for (let k = 0; k < 3; k++) amount = riskUsd / (stopPct / 100 + roundTripCost(kind, Math.max(1, amount), price, liq));
    }
    return { amount: Math.max(0, Math.min(amount, paper.cash)), riskUsd, cappedByCash: amount > paper.cash };
  }

  function readTicket() {
    return { amount: parseNum($('t-amount').value), stopPct: parseNum($('t-stop').value), targetPct: parseNum($('t-target').value) };
  }

  function renderPlan() {
    const sym = state.selected;
    const a = state.analysis[sym];
    const price = priceOf(sym);
    const kind = kindOf(sym);
    const liq = liqOf(sym);
    const hasPlan = !!(a && !a.insufficient && !a.noModels && a.values && a.values.atr);
    const p = hasPlan ? Strategy.makePlan(price ?? a.price, a.values.atr, cfg()) : null;

    if (p) {
      const enter = a.signal === 'ENTRAR';
      $('plan-title').textContent = enter ? 'Plan de operación' : 'Así sería una operación ahora';
      $('plan-hint').textContent = enter
        ? 'Niveles calculados sobre el precio actual, con el tamaño típico de las velas (ATR).'
        : 'La estrategia no recomienda entrar ahora. Los niveles son solo una referencia; puedes simular la compra igualmente para ver qué habría pasado.';
      $('ladder').innerHTML =
        `<div class="ladder__seg ladder__seg--target" style="flex:${p.rr}"><span>Objetivo</span><span><b>${fmtPrice(p.target)}</b> <span class="ladder__pct">${fmtPct(p.targetPct)}</span></span></div>` +
        `<div class="ladder__entry"><span>Entrada</span><b>${fmtPrice(p.entry)}</b></div>` +
        `<div class="ladder__seg ladder__seg--stop" style="flex:1"><span>Stop</span><span><b>${fmtPrice(p.stop)}</b> <span class="ladder__pct">${fmtPct(-p.stopPct)}</span></span></div>`;
    } else {
      $('plan-title').textContent = 'Operar';
      $('plan-hint').textContent = price == null ? 'Esperando el precio de esta moneda…' : 'No hay historia suficiente para calcular niveles con la estrategia. Elige tú el stop y el objetivo.';
      $('ladder').innerHTML = '';
    }

    $('ticket-title').textContent = `Comprar ${baseOf(sym)} con dinero ficticio`;
    // Al cambiar de moneda se rellena la ficha con los niveles del plan (o unos valores típicos).
    if (state.ticketFor !== sym && price != null) {
      state.ticketFor = sym;
      const stop = p ? Math.round(p.stopPct * 10) / 10 : kind === 'dex' ? 25 : 5;
      const target = p ? Math.round(p.targetPct * 10) / 10 : kind === 'dex' ? 50 : 10;
      $('t-stop').value = stop;
      $('t-target').value = target;
      const sug = suggestedAmount(kind, price, liq, stop);
      $('t-amount').value = sug.amount >= 1 ? Math.floor(sug.amount) : '';
      $('t-error').textContent = '';
    }

    const out = [];
    const tk = readTicket();
    $('t-buy').disabled = price == null;
    state.planSize = null;
    if (price == null) {
      $('calc-out').innerHTML = '';
      return;
    }
    const stopPct = tk.stopPct > 0 && tk.stopPct < 100 ? tk.stopPct : null;
    const sug = suggestedAmount(kind, price, liq, stopPct);
    state.planSize = { amount: sug.amount };
    const sum = Paper.summary(paper);
    if (tk.amount > 0) {
      const b = Paper.buyFill({ kind, amount: tk.amount, price, liquidityUsd: liq });
      const cost = roundTripCost(kind, tk.amount, price, liq);
      out.push(`<p>Con <strong>${fmtUsd(tk.amount)}</strong> recibirías unas <strong>${fmtQty(b.qty)} ${esc(baseOf(sym))}</strong> a un precio medio de ${fmtPrice(b.fillPrice)} (${fmtPct(b.slip * 100, 2)} sobre el precio actual).</p>`);
      if (stopPct) {
        const lossNet = Paper.sellFill({ kind, qty: b.qty, price: price * (1 - stopPct / 100), liquidityUsd: liq }).net - tk.amount;
        out.push(`<p>Si salta el stop (${fmtPct(-stopPct)}) perderías unos <strong class="neg">${fmtUsd(-lossNet)}</strong>, el ${fmtNum((-lossNet / sum.equity) * 100, 1)} % de tu cartera.</p>`);
      } else {
        out.push(`<p class="calc__warn">Sin stop puedes perder los ${fmtUsd(tk.amount)} enteros${kind === 'dex' ? ': muchas memecoins acaban valiendo casi cero' : ''}.</p>`);
      }
      if (tk.targetPct > 0) {
        const gainNet = Paper.sellFill({ kind, qty: b.qty, price: price * (1 + tk.targetPct / 100), liquidityUsd: liq }).net - tk.amount;
        out.push(`<p>Si llega al objetivo (${fmtPct(tk.targetPct)}) ganarías unos <strong class="pos">${fmtUsd(gainNet)}</strong>, ya descontados los costes.</p>`);
      }
      out.push(`<p>Solo entrar y salir te cuesta un ${fmtNum(cost * 100, 2)} % (${fmtUsd(cost * tk.amount)}) en comisiones y deslizamiento.</p>`);
      if (kind === 'dex' && b.slip > 0.03) out.push(`<p class="calc__warn">Tu compra movería el precio un ${fmtNum(b.slip * 100, 1)} %: para esta liquidez es una cantidad grande.</p>`);
      if (tk.amount > paper.cash + 1e-9) out.push(`<p class="calc__warn">Solo tienes ${fmtUsd(paper.cash)} disponibles.</p>`);
    }
    out.push(`<p class="calc__hint">Para arriesgar el ${fmtNum(settings.riskPct, 1)} % de tu cartera (${fmtUsd(sug.riskUsd)})${stopPct ? ` con un stop del ${fmtNum(stopPct, 1)} %` : ' sin stop'}, la cantidad sugerida es <strong>${fmtUsd(sug.amount)}</strong>${sug.cappedByCash ? ' (limitada por tu dinero disponible)' : ''}.</p>`);
    const held = paper.trades.filter((t) => t.status === 'open' && t.key === sym).length;
    if (held) out.push(`<p class="calc__warn">Ya tienes ${held === 1 ? 'una operación abierta' : `${held} operaciones abiertas`} en esta moneda.</p>`);
    if (kind === 'dex') {
      const m = state.dexMeta[Dex.mintOf(sym)] || {};
      if (m.liquidityUsd !== null && m.liquidityUsd < 100000) out.push(`<p class="calc__warn">Liquidez muy baja (${fmtUsd(m.liquidityUsd, true)}): el precio es fácil de manipular y hay riesgo de que los creadores retiren el dinero (rug pull).</p>`);
      if (m.createdAt && Date.now() - m.createdAt < 72 * 3600e3) out.push(`<p class="calc__warn">Moneda creada hace ${Math.max(1, Math.round((Date.now() - m.createdAt) / 3600e3))} h: las monedas tan nuevas son las más volátiles y las que más se abandonan.</p>`);
    }
    $('calc-out').innerHTML = out.join('');
  }

  function buyFromTicket(ev) {
    ev.preventDefault();
    const sym = state.selected;
    const price = priceOf(sym);
    const tk = readTicket();
    if (Number.isNaN(tk.amount) || Number.isNaN(tk.stopPct) || Number.isNaN(tk.targetPct)) {
      $('t-error').textContent = 'Revisa los números: usa solo cifras (con punto o coma decimal).';
      return;
    }
    const r = Paper.open(paper, {
      id: newId(),
      key: sym,
      kind: kindOf(sym),
      symbol: baseOf(sym),
      name: Dex.isKey(sym) ? (state.dexMeta[Dex.mintOf(sym)] || {}).name : pretty(sym),
      amount: tk.amount,
      price,
      liquidityUsd: liqOf(sym),
      stopPct: tk.stopPct,
      targetPct: tk.targetPct,
      now: Date.now(),
    });
    if (!r.ok) {
      $('t-error').textContent = r.error;
      return;
    }
    $('t-error').textContent = '';
    // Con precios simulados cada temporalidad es una serie distinta: la operación solo se sigue con la suya.
    r.trade.demo = isDemoData(sym);
    r.trade.interval = settings.interval;
    savePaper();
    toast({ signal: 'ENTRAR', title: `Compra simulada: ${fmtUsd(tk.amount)} en ${baseOf(sym)}`, body: `Precio medio ${fmtPrice(r.trade.entryPrice)}. La verás evolucionar en “Mi cartera”.` });
    renderAll();
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    $('book').scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  }

  // ───────────────────────── Cartera (dinero ficticio) ─────────────────────────

  const newId = () => `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`.slice(0, 20);
  const REASON = { manual: 'Vendida por ti', stop: 'Saltó el stop', target: 'Objetivo alcanzado', copy: 'El trader vendió' };

  function duration(ms) {
    const m = Math.max(0, Math.round(ms / 60000));
    if (m < 60) return `${m} min`;
    if (m < 48 * 60) return `${Math.round(m / 60)} h`;
    return `${Math.round(m / 1440)} d`;
  }

  /** Situación de la señal de un par para quien ya está dentro: solo "ESPERAR" si la puntuación cayó al umbral de salida. */
  function heldSignal(a) {
    if (!a || a.insufficient || !a.signal) return null;
    if (a.signal === 'EVITAR') return 'EVITAR';
    return a.score <= Strategy.DEFAULTS.exitScore ? 'ESPERAR' : 'A_FAVOR';
  }

  function notifyClose(t) {
    const win = t.pnl >= 0;
    const what = t.reason === 'stop' ? 'saltó tu stop' : t.reason === 'target' ? 'objetivo alcanzado' : 'vendida';
    deliver(
      { signal: win ? 'ENTRAR' : 'EVITAR', title: `${t.symbol}: ${what}`, body: `Operación simulada cerrada a ${fmtPrice(t.exitPrice)}. Resultado: ${money(t.pnl)} (${fmtPct(t.pnlPct)}).`, symbol: t.key },
      win ? 'entry' : 'exit',
      settings.alerts.enabled
    );
  }

  /**
   * Actualiza las operaciones abiertas con los precios y velas que ya hay: extremos alcanzados, stops y objetivos
   * (también los que se tocaron con la web cerrada, mirando las velas) y avisos si la señal de su moneda pierde fuerza.
   */
  function checkTrades() {
    const open = paper.trades.filter((t) => t.status === 'open');
    if (!open.length) return;
    let changed = false;
    for (const t of open) {
      if (!!t.demo !== isDemoData(t.key) || (t.demo && t.interval !== settings.interval)) continue; // otra serie de precios
      const price = priceOf(t.key);
      const liq = liqOf(t.key);
      const scan = Paper.scanCandles(t, state.candles[t.key]);
      if (scan.best !== t.best || scan.worst !== t.worst) {
        t.best = scan.best;
        t.worst = scan.worst;
        changed = true;
      }
      if (scan.hit) {
        Paper.close(paper, t.id, { price: scan.hit.price, liquidityUsd: liq, reason: scan.hit.reason, now: Math.max(t.openedAt, scan.hit.time) });
        notifyClose(t);
        changed = true;
        continue;
      }
      if (price != null) {
        Paper.mark(t, price, liq);
        changed = true;
        const hit = Paper.liveHit(t, price);
        if (hit) {
          Paper.close(paper, t.id, { price: hit.price, liquidityUsd: liq, reason: hit.reason, now: Date.now() });
          notifyClose(t);
        }
      }
    }
    if (changed) savePaper();

    const held = paper.trades.filter((t) => t.status === 'open').map((t) => t.key);
    const current = {};
    for (const k of held) {
      const h = heldSignal(state.analysis[k]);
      if (h) current[k] = h;
    }
    for (const c of Account.signalChanges(state.posSignal, current, held)) {
      deliver(
        { signal: c.to, title: `${pretty(c.symbol)}: la señal pasó a ${WORD[c.to] || c.to}`, body: 'Tienes una operación simulada abierta en esta moneda.', symbol: c.symbol },
        c.to === 'EVITAR' ? 'avoid' : 'exit',
        settings.alerts.enabled
      );
    }
    state.posSignal = { ...state.posSignal, ...current };
  }

  const pnlClass = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
  const coinCell = (t) =>
    `<button type="button" class="book__coin" data-act="select" data-key="${esc(t.key)}">${esc(t.symbol)}</button>` +
    (t.kind === 'dex' || t.demo ? `<span class="book__chain">${[t.kind === 'dex' ? 'Solana' : '', t.demo ? `datos simulados ${esc(TF_LABEL[t.interval] || '')}` : ''].filter(Boolean).join(' · ')}</span>` : '');

  function renderPortfolio() {
    const sum = Paper.summary(paper);
    $('book-stats').innerHTML =
      `<div><dt>Valor de la cartera</dt><dd class="book__big">${fmtUsd(sum.equity)} <small class="${pnlClass(sum.totalPnl)}">${fmtPct(sum.totalPnlPct, 2)}</small></dd></div>` +
      `<div><dt>Resultado total</dt><dd class="${pnlClass(sum.totalPnl)}">${money(sum.totalPnl)}</dd><dd class="book__sub">cerradas ${money(sum.realized)} · abiertas ${money(sum.unrealized)}</dd></div>` +
      `<div><dt>Disponible</dt><dd>${fmtUsd(sum.cash)}</dd><dd class="book__sub">de ${fmtUsd(sum.startBalance)} iniciales</dd></div>` +
      `<div><dt>En operaciones</dt><dd>${fmtUsd(sum.openNet)}</dd><dd class="book__sub">${sum.openCount} abierta${sum.openCount === 1 ? '' : 's'}${sum.openCount ? ` · en riesgo ${fmtUsd(sum.openRisk)}` : ''}</dd></div>` +
      `<div><dt>Aciertos</dt><dd>${sum.winRate === null ? '–' : `${fmtNum(sum.winRate, 0)} %`}</dd><dd class="book__sub">${sum.wins} ganadas · ${sum.losses} perdidas</dd></div>` +
      `<div><dt>Costes pagados</dt><dd>${fmtUsd(sum.costs)}</dd><dd class="book__sub">comisiones y deslizamiento</dd></div>`;

    const open = paper.trades.filter((t) => t.status === 'open');
    if (!open.length) {
      $('book-open').innerHTML = '<p class="book__empty">No tienes operaciones abiertas. Elige una moneda de la lista, pon una cantidad de dinero ficticio y pulsa <b>Comprar</b>: aquí verás cómo evoluciona minuto a minuto.</p>';
    } else {
      $('book-open').innerHTML =
        '<table class="book__table"><caption class="sr-only">Operaciones abiertas</caption><thead><tr>' +
        '<th>Moneda</th><th>Invertido</th><th>Entrada</th><th>Ahora</th><th>Resultado</th><th>Mejor / peor</th><th>Stop / objetivo</th><th>Abierta</th><th></th></tr></thead><tbody>' +
        open
          .map((t) => {
            const v = Paper.valueOf(t);
            const best = (t.best / t.marketEntry - 1) * 100;
            const worst = (t.worst / t.marketEntry - 1) * 100;
            const sl = t.stop === null ? 'sin stop' : `${fmtPrice(t.stop)}${t.lastPrice ? ` <small>(${fmtPct((t.stop / t.lastPrice - 1) * 100)})</small>` : ''}`;
            const tg = t.target === null ? 'sin objetivo' : `${fmtPrice(t.target)}${t.lastPrice ? ` <small>(${fmtPct((t.target / t.lastPrice - 1) * 100)})</small>` : ''}`;
            const stale = priceOf(t.key) == null ? ' <small class="neg">sin precio en vivo</small>' : '';
            return (
              `<tr><td data-label="Moneda">${coinCell(t)}</td>` +
              `<td data-label="Invertido">${fmtUsd(t.amount)}</td>` +
              `<td data-label="Entrada">${fmtPrice(t.entryPrice)}</td>` +
              `<td data-label="Ahora">${fmtPrice(t.lastPrice)}${stale}</td>` +
              `<td data-label="Resultado" class="${pnlClass(v && v.pnl)}"><b>${v ? money(v.pnl) : '–'}</b> <small>${v ? fmtPct(v.pnlPct) : ''}</small></td>` +
              `<td data-label="Mejor / peor"><span class="pos">${fmtPct(best)}</span> / <span class="neg">${fmtPct(worst)}</span></td>` +
              `<td data-label="Stop / objetivo">${sl}<br>${tg}</td>` +
              `<td data-label="Abierta">${duration(Date.now() - t.openedAt)}</td>` +
              `<td><button type="button" class="btn btn--small" data-act="sell" data-id="${esc(t.id)}">Vender</button></td></tr>`
            );
          })
          .join('') +
        '</tbody></table>';
    }

    const closed = paper.trades.filter((t) => t.status === 'closed');
    $('book-history-title').innerHTML = closed.length
      ? `Historial: ${closed.length} operaci${closed.length === 1 ? 'ón' : 'ones'} cerrada${closed.length === 1 ? '' : 's'} · <span class="${pnlClass(sum.realized)}">${money(sum.realized)}</span>`
      : 'Historial: todavía no has cerrado ninguna operación';
    $('book-history').innerHTML = closed.length
      ? '<table class="book__table"><caption class="sr-only">Operaciones cerradas</caption><thead><tr>' +
        '<th>Moneda</th><th>Invertido</th><th>Entrada → salida</th><th>Motivo</th><th>Resultado</th><th>Si la hubieras mantenido</th><th>Duración</th></tr></thead><tbody>' +
        closed
          .slice(0, 100)
          .map((t) => {
            const h = Paper.ifHeld(t, priceOf(t.key), liqOf(t.key) ?? t.lastLiq);
            return (
              `<tr><td data-label="Moneda">${coinCell(t)}</td>` +
              `<td data-label="Invertido">${fmtUsd(t.amount)}</td>` +
              `<td data-label="Entrada → salida">${fmtPrice(t.entryPrice)} → ${fmtPrice(t.exitPrice)}</td>` +
              `<td data-label="Motivo">${REASON[t.reason] || t.reason}</td>` +
              `<td data-label="Resultado" class="${pnlClass(t.pnl)}"><b>${money(t.pnl)}</b> <small>${fmtPct(t.pnlPct)}</small></td>` +
              `<td data-label="Si la hubieras mantenido">${h ? `<span class="${pnlClass(h.pnl)}">${money(h.pnl)}</span> <small>hoy</small>` : '–'}</td>` +
              `<td data-label="Duración">${duration(t.closedAt - t.openedAt)}</td></tr>`
            );
          })
          .join('') +
        '</tbody></table><div class="book__tools"><button type="button" class="btn btn--quiet btn--small" id="book-clear">Borrar historial</button></div>'
      : '';
  }

  function sellTrade(id) {
    const t = paper.trades.find((x) => x.id === id && x.status === 'open');
    if (!t) return;
    const price = priceOf(t.key) ?? t.lastPrice;
    if (price == null) return toast({ signal: 'ESPERAR', title: 'Sin precio', body: 'Todavía no hay precio de esta moneda.' });
    const v = Paper.valueOf(t, price, liqOf(t.key) ?? t.lastLiq);
    if (!confirm(`¿Vender ${t.symbol}? Recibirías unos ${fmtUsd(v.net)} (${money(v.pnl)}).`)) return;
    Paper.close(paper, id, { price, liquidityUsd: liqOf(t.key) ?? t.lastLiq, reason: 'manual', now: Date.now() });
    savePaper();
    notifyClose(t);
    renderAll();
  }

  function exportPaper() {
    const data = { app: 'radar-trading', kind: 'paper', version: 1, savedAt: new Date().toISOString(), paper };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `radar-cartera-${data.savedAt.slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function importPaper(file) {
    const info = (title, body) => toast({ signal: 'ESPERAR', title, body });
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) return info('No se pudo cargar la copia', 'El archivo es demasiado grande.');
    try {
      const data = JSON.parse(await file.text());
      if (!data || data.app !== 'radar-trading' || data.kind !== 'paper' || !data.paper || data.paper.version !== Paper.VERSION) throw new Error('formato');
      if (paper.trades.length && !confirm('Esto sustituye tu cartera actual por la de la copia. ¿Continuar?')) return;
      paper = Paper.sanitize(data.paper);
      savePaper();
      state.posSignal = {};
      renderAll();
      info('Copia cargada', `${paper.trades.length} operación(es) recuperada(s).`);
    } catch (_) {
      info('No se pudo cargar la copia', 'El archivo no es una copia válida de la cartera.');
    }
  }

  function resetPaper() {
    const raw = prompt('¿Con cuánto dinero ficticio quieres empezar? Se borrarán todas las operaciones.', String(paper.startBalance));
    if (raw === null) return;
    const n = parseNum(raw);
    if (!(n >= 10 && n <= 1e9)) return toast({ signal: 'ESPERAR', title: 'Cantidad no válida', body: 'Escribe una cantidad entre 10 y 1.000.000.000.' });
    paper = Paper.create(n);
    savePaper();
    state.posSignal = {};
    state.ticketFor = null;
    renderAll();
  }

  // ───────────────────────── Copytrading ─────────────────────────

  const COPY_MODES = { notify: 'Solo avisar', auto: 'Copiar automáticamente', off: 'En pausa' };

  function loadCopy() {
    const raw = store.get(COPY_KEY) || {};
    const wallets = (Array.isArray(raw.wallets) ? raw.wallets : Copy.SUGGESTED_WALLETS.map((w) => ({ ...w, mode: 'notify', amount: 100 })))
      .filter((w) => w && Copy.ADDR_RE.test(w.address))
      .slice(0, MAX_WALLETS)
      .map((w) => ({ address: w.address, name: String(w.name || w.address.slice(0, 6)).slice(0, 30), mode: COPY_MODES[w.mode] ? w.mode : 'notify', amount: num(w.amount, 1, 1e7, 100) }));
    return {
      rpc: typeof raw.rpc === 'string' && /^https:\/\/[^\s]+$/i.test(raw.rpc) ? raw.rpc.slice(0, 300) : Copy.DEFAULT_RPC,
      wallets: wallets.filter((w, i, a) => a.findIndex((x) => x.address === w.address) === i),
      lastSig: raw.lastSig && typeof raw.lastSig === 'object' ? raw.lastSig : {},
      events: Array.isArray(raw.events) ? raw.events.filter((e) => e && typeof e.signature === 'string').slice(0, 100) : [],
    };
  }
  const copy = loadCopy();
  const saveCopy = () => store.set(COPY_KEY, copy);
  const copyRun = { busy: false, nextAt: 0, lastAt: 0, error: null, walletErr: {}, startedAt: Date.now() };

  const walletOf = (addr) => copy.wallets.find((w) => w.address === addr);
  const openCopies = (addr, mint) => paper.trades.filter((t) => t.status === 'open' && t.copy && t.copy.wallet === addr && t.key === Dex.keyOf(mint));

  /** Precio de SOL en dólares: el de Binance si está en la lista; si no, el de DexScreener. */
  async function solUsd() {
    const p = priceOf('SOLUSDT');
    if (p) return p;
    try {
      const m = await Dex.fetchTokens([Copy.WSOL]);
      return m[Copy.WSOL] ? m[Copy.WSOL].priceUsd : null;
    } catch (_) {
      return null;
    }
  }

  /** Copia una compra en la cartera ficticia. Devuelve { ok, error? }. */
  function copyBuy(ev, w, { manual = false } = {}) {
    const meta = state.dexMeta[ev.mint];
    const fresh = manual || Date.now() - (ev.time || 0) < 180000;
    // Al copiar en el momento, entras al precio de mercado de ahora (normalmente peor que el del trader, que entró
    // antes); al ponerte al día con operaciones de cuando la web estaba cerrada, se usa el precio al que compró él.
    const price = manual ? meta && meta.priceUsd : fresh ? (meta && meta.priceUsd) || ev.priceUsd : ev.priceUsd || (meta && meta.priceUsd);
    if (!(price > 0)) return { ok: false, error: 'sin precio de la moneda' };
    if (openCopies(w.address, ev.mint).length >= 3) return { ok: false, error: 'ya tienes 3 copias abiertas de esta moneda' };
    const r = Paper.open(paper, {
      id: newId(),
      key: Dex.keyOf(ev.mint),
      kind: 'dex',
      symbol: ev.symbol || (meta && meta.symbol) || ev.mint.slice(0, 4),
      name: meta ? meta.name : '',
      amount: w.amount,
      price,
      liquidityUsd: meta ? meta.liquidityUsd : null,
      stopPct: null,
      targetPct: null,
      now: fresh ? Date.now() : ev.time,
    });
    if (!r.ok) return { ok: false, error: r.error };
    r.trade.copy = { wallet: w.address, name: w.name, sig: ev.signature, traderPrice: ev.priceUsd || null };
    savePaper();
    return { ok: true };
  }

  /** Vende en la cartera la misma parte que vendió el trader. Devuelve cuántas operaciones se tocaron. */
  function copySell(ev, w, { manual = false } = {}) {
    const meta = state.dexMeta[ev.mint];
    const fresh = manual || Date.now() - (ev.time || 0) < 180000;
    const price = fresh ? (meta && meta.priceUsd) || ev.priceUsd : ev.priceUsd || (meta && meta.priceUsd);
    if (!(price > 0)) return 0;
    let n = 0;
    for (const t of openCopies(w.address, ev.mint)) {
      const done = Paper.reduce(paper, t.id, manual ? 1 : ev.soldFraction || 1, { price, liquidityUsd: meta ? meta.liquidityUsd : t.lastLiq, reason: 'copy', now: fresh ? Date.now() : ev.time, newId: newId() });
      if (done) n++;
    }
    if (n) savePaper();
    return n;
  }

  /** Revisa las billeteras seguidas, registra sus operaciones nuevas, avisa y copia según el modo de cada una. */
  async function pollCopy() {
    const active = copy.wallets.filter((w) => w.mode !== 'off');
    if (copyRun.busy || !active.length) return;
    copyRun.busy = true;
    renderCopyStatus();
    const sol = await solUsd();
    const fresh = [];
    copyRun.error = null;
    for (const w of active) {
      try {
        const r = await Copy.poll({ rpcUrl: copy.rpc, wallet: w.address, lastSig: copy.lastSig[w.address], solUsd: sol });
        copy.lastSig[w.address] = r.lastSig;
        delete copyRun.walletErr[w.address];
        for (const ev of r.events) if (!copy.events.some((e) => e.signature === ev.signature)) fresh.push({ ...ev, name: w.name });
      } catch (e) {
        copyRun.walletErr[w.address] = e.message;
        if (e.code === 'forbidden' || e.code === 'network' || e.code === 'bad-rpc') {
          copyRun.error = e.message;
          break; // el RPC no funciona: no tiene sentido seguir con el resto
        }
      }
    }
    if (fresh.length) {
      try {
        Object.assign(state.dexMeta, await Dex.fetchTokens(fresh.map((e) => e.mint)));
      } catch (_) {
        /* sin precio actual se usará el del trader */
      }
      for (const ev of fresh.sort((a, b) => (a.time || 0) - (b.time || 0))) handleCopyEvent(ev);
    }
    copy.events = copy.events.slice(0, 100);
    saveCopy();
    copyRun.busy = false;
    copyRun.lastAt = Date.now();
    copyRun.nextAt = Date.now() + COPY_EVERY_MS;
    if (fresh.length) renderAll();
    else renderCopy();
  }

  function handleCopyEvent(ev) {
    const w = walletOf(ev.wallet);
    if (!w) return;
    const meta = state.dexMeta[ev.mint];
    const sym = (meta && meta.symbol) || `${ev.mint.slice(0, 4)}…`;
    const rec = { signature: ev.signature, wallet: ev.wallet, name: w.name, side: ev.side, mint: ev.mint, symbol: sym, usd: ev.usd, priceUsd: ev.priceUsd, soldFraction: ev.soldFraction, time: ev.time || Date.now(), status: 'notified', note: '' };
    const size = ev.usd ? ` por ${fmtUsd(ev.usd)}` : '';
    let title;
    let body;
    if (ev.side === 'buy') {
      title = `${w.name} compró ${sym}${size}`;
      if (w.mode === 'auto') {
        const r = copyBuy({ ...ev, symbol: sym }, w);
        rec.status = r.ok ? 'copied' : 'failed';
        rec.note = r.ok ? `copiada con ${fmtUsd(w.amount)}` : r.error;
        body = r.ok ? `Copiado en tu cartera ficticia con ${fmtUsd(w.amount)}.` : `No se pudo copiar: ${r.error}.`;
      } else body = `Pulsa “Copiar” en Copytrading para comprar tú con ${fmtUsd(w.amount)} ficticios.`;
    } else {
      const pct = ev.soldFraction ? `el ${fmtNum(ev.soldFraction * 100, 0)} % de ` : '';
      title = `${w.name} vendió ${pct}${sym}${size}`;
      const held = openCopies(w.address, ev.mint).length;
      if (w.mode === 'auto' && held) {
        const n = copySell(ev, w);
        rec.status = n ? 'copied' : 'failed';
        rec.note = n ? 'vendida la misma parte' : 'sin precio para vender';
        body = n ? 'Vendida la misma parte en tu cartera ficticia.' : 'No se pudo vender: sin precio.';
      } else {
        rec.note = held ? 'tienes copias abiertas' : 'no tenías esta moneda';
        body = held ? 'Tienes copias abiertas de esta moneda: pulsa “Vender” en Copytrading si quieres seguirle.' : 'No tenías esta moneda copiada.';
      }
    }
    copy.events.unshift(rec);
    deliver({ signal: ev.side === 'buy' ? 'ENTRAR' : 'EVITAR', title, body, symbol: Dex.keyOf(ev.mint) }, ev.side === 'buy' ? 'entry' : 'exit', settings.alerts.enabled);
  }

  function renderCopyStatus() {
    const el = $('copy-status');
    const active = copy.wallets.filter((w) => w.mode !== 'off').length;
    el.dataset.state = copyRun.error ? 'error' : 'ok';
    el.textContent = copyRun.error
      ? `${copyRun.error}.`
      : !active
        ? 'Sin billeteras activas.'
        : copyRun.busy
          ? `Revisando ${active} billetera${active === 1 ? '' : 's'}…`
          : copyRun.lastAt
            ? `Revisa ${active} billetera${active === 1 ? '' : 's'} cada ${COPY_EVERY_MS / 1000} s · última revisión ${ago(copyRun.lastAt)}`
            : 'Preparando…';
  }

  function renderCopy() {
    renderCopyStatus();
    const stats = Copy.statsByWallet(paper.trades);
    $('copy-wallets').innerHTML = copy.wallets.length
      ? copy.wallets
          .map((w) => {
            const st = stats[w.address];
            const err = copyRun.walletErr[w.address];
            const statsText = st
              ? `Copiándole: ${st.closed} cerrada${st.closed === 1 ? '' : 's'}, <span class="${pnlClass(st.pnl)}">${money(st.pnl)}</span>${st.winRate === null ? '' : `, ${fmtNum(st.winRate, 0)} % de aciertos`}${st.open ? ` · ${st.open} abierta${st.open === 1 ? '' : 's'}` : ''}`
              : 'Aún no has copiado ninguna operación suya.';
            return (
              `<li class="copy__wallet"><div class="copy__whead"><span class="copy__wname">${esc(w.name)}</span>` +
              `<span class="copy__addr"><code>${esc(w.address.slice(0, 4))}…${esc(w.address.slice(-4))}</code> · ` +
              `<a href="https://kolscan.io/account/${esc(w.address)}" target="_blank" rel="noopener noreferrer">kolscan</a> · ` +
              `<a href="https://solscan.io/account/${esc(w.address)}" target="_blank" rel="noopener noreferrer">solscan</a></span></div>` +
              `<p class="copy__wstats">${statsText}${err ? ` <span class="neg">· ${esc(err)}</span>` : ''}</p>` +
              `<div class="copy__controls"><select data-copy-mode="${esc(w.address)}" aria-label="Qué hacer cuando ${esc(w.name)} opere">` +
              Object.entries(COPY_MODES).map(([k, v]) => `<option value="${k}" ${w.mode === k ? 'selected' : ''}>${v}</option>`).join('') +
              `</select><label>$ por operación <input data-copy-amount="${esc(w.address)}" inputmode="decimal" value="${w.amount}" /></label>` +
              `<button type="button" class="btn btn--quiet btn--small" data-copy-remove="${esc(w.address)}">Dejar de seguir</button></div></li>`
            );
          })
          .join('')
      : '<li class="copy__empty">No sigues a nadie todavía. Añade la billetera de un trader abajo.</li>';

    const CHIP = { copied: 'Copiada', notified: 'Aviso', failed: 'No copiada' };
    $('copy-feed').innerHTML = copy.events.length
      ? copy.events
          .slice(0, 40)
          .map((e, i) => {
            const w = walletOf(e.wallet);
            const held = w ? openCopies(w.address, e.mint).length : 0;
            const action =
              e.status === 'notified' && w && e.side === 'buy'
                ? `<button type="button" class="btn btn--small" data-copy-do="${i}">Copiar (${fmtUsd(w.amount)})</button>`
                : e.status === 'notified' && w && e.side === 'sell' && held
                  ? `<button type="button" class="btn btn--small" data-copy-do="${i}">Vender</button>`
                  : `<span class="copy__chip" data-s="${e.status}">${CHIP[e.status] || e.status}</span>`;
            const what = e.side === 'buy' ? 'compró' : `vendió${e.soldFraction ? ` el ${fmtNum(e.soldFraction * 100, 0)} %` : ''}`;
            return (
              `<li class="copy__ev"><div>${esc(e.name)} ${what} <a href="https://dexscreener.com/solana/${esc(e.mint)}" target="_blank" rel="noopener noreferrer">${esc(e.symbol)}</a>` +
              `${e.usd ? ` · ${fmtUsd(e.usd)}` : ''}<small>${ago(e.time)}${e.priceUsd ? ` · a ${fmtPrice(e.priceUsd)}` : ''}${e.note ? ` · ${esc(e.note)}` : ''}</small></div>${action}</li>`
            );
          })
          .join('')
      : '<li class="copy__empty">Aquí aparecerá cada compra y venta de los traders que sigues desde que abriste la app (y las que hicieron mientras estaba cerrada, hasta las 25 últimas por billetera).</li>';
  }

  async function copyManual(i) {
    const e = copy.events[i];
    const w = e && walletOf(e.wallet);
    if (!e || !w || e.status !== 'notified') return;
    try {
      Object.assign(state.dexMeta, await Dex.fetchTokens([e.mint]));
    } catch (_) {
      /* se intentará con el precio que ya haya */
    }
    if (e.side === 'buy') {
      const r = copyBuy(e, w, { manual: true });
      e.status = r.ok ? 'copied' : 'failed';
      e.note = r.ok ? `copiada a mano con ${fmtUsd(w.amount)}` : r.error;
      toast({ signal: r.ok ? 'ENTRAR' : 'ESPERAR', title: r.ok ? `Copiada la compra de ${e.symbol}` : 'No se pudo copiar', body: r.ok ? `Compra simulada de ${fmtUsd(w.amount)} al precio actual.` : r.error });
    } else {
      const n = copySell(e, w, { manual: true });
      e.status = n ? 'copied' : 'failed';
      e.note = n ? 'vendida a mano' : 'sin precio para vender';
    }
    saveCopy();
    renderAll();
  }

  function bindCopy() {
    $('copy-form').addEventListener('submit', (ev) => {
      ev.preventDefault();
      const addr = $('copy-addr').value.trim();
      const name = $('copy-name').value.trim() || `${addr.slice(0, 4)}…${addr.slice(-4)}`;
      if (!Copy.ADDR_RE.test(addr)) return void ($('copy-msg').textContent = 'Esa no parece una dirección de Solana (32 a 44 letras y números, sin 0, O, I ni l).');
      if (walletOf(addr)) return void ($('copy-msg').textContent = 'Ya sigues esa billetera.');
      if (copy.wallets.length >= MAX_WALLETS) return void ($('copy-msg').textContent = `Como máximo ${MAX_WALLETS} billeteras: el RPC gratuito no da para más.`);
      copy.wallets.push({ address: addr, name: name.slice(0, 30), mode: 'notify', amount: 100 });
      $('copy-addr').value = '';
      $('copy-name').value = '';
      $('copy-msg').textContent = '';
      saveCopy();
      renderCopy();
      copyRun.nextAt = 0; // revisar ya (la primera vez solo fija el punto de partida)
    });
    $('copy').addEventListener('change', (ev) => {
      const m = ev.target.closest('[data-copy-mode]');
      const a = ev.target.closest('[data-copy-amount]');
      if (m) {
        const w = walletOf(m.dataset.copyMode);
        if (w && COPY_MODES[m.value]) w.mode = m.value;
      } else if (a) {
        const w = walletOf(a.dataset.copyAmount);
        if (w) w.amount = num(parseNum(a.value), 1, 1e7, w.amount);
      } else return;
      saveCopy();
      setTimeout(renderCopy); // no repintar mientras el campo pierde el foco
    });
    $('copy').addEventListener('click', (ev) => {
      const rm = ev.target.closest('[data-copy-remove]');
      const doIt = ev.target.closest('[data-copy-do]');
      if (rm) {
        const w = walletOf(rm.dataset.copyRemove);
        if (!w || !confirm(`¿Dejar de seguir a ${w.name}? Sus copias abiertas se mantienen en tu cartera.`)) return;
        copy.wallets = copy.wallets.filter((x) => x.address !== w.address);
        delete copy.lastSig[w.address];
        saveCopy();
        renderCopy();
      } else if (doIt) copyManual(Number(doIt.dataset.copyDo));
    });
    $('copy-rpc').addEventListener('change', () => {
      const v = $('copy-rpc').value.trim();
      copy.rpc = /^https:\/\/[^\s]+$/i.test(v) ? v.slice(0, 300) : Copy.DEFAULT_RPC;
      $('copy-rpc').value = copy.rpc;
      copyRun.error = null;
      saveCopy();
      copyRun.nextAt = 0;
    });
  }

  // ───────────────────────── Memecoins: búsqueda y lista ─────────────────────────

  async function searchDex(ev) {
    ev.preventDefault();
    const q = $('dex-q').value.trim();
    const el = $('dex-results');
    if (q.length < 2) return;
    el.innerHTML = '<li class="dexsearch__msg">Buscando…</li>';
    try {
      state.dexResults = await Dex.search(q);
    } catch (e) {
      el.innerHTML = `<li class="dexsearch__msg">${esc(e.message)}.</li>`;
      return;
    }
    renderDexResults();
  }

  function renderDexResults() {
    const el = $('dex-results');
    if (!state.dexResults.length) {
      el.innerHTML = '<li class="dexsearch__msg">No hay resultados en Solana.</li>';
      return;
    }
    el.innerHTML = state.dexResults
      .map((r) => {
        const have = settings.dex.some((t) => t.mint === r.mint);
        const age = r.createdAt ? duration(Date.now() - r.createdAt) : '?';
        const low = r.liquidityUsd !== null && r.liquidityUsd < 100000;
        return (
          `<li class="dexsearch__item"><div><b>${esc(r.symbol)}</b> <span class="dexsearch__name">${esc(r.name)}</span>` +
          `<div class="dexsearch__meta">${fmtPrice(r.priceUsd)} · liquidez <span class="${low ? 'neg' : ''}">${fmtUsd(r.liquidityUsd, true)}</span> · ${esc(age)} · <code title="${esc(r.mint)}">${esc(r.mint.slice(0, 4))}…${esc(r.mint.slice(-4))}</code></div></div>` +
          `<button type="button" class="btn btn--small" data-add-dex="${esc(r.mint)}" ${have ? 'disabled' : ''}>${have ? 'En la lista' : 'Añadir'}</button></li>`
        );
      })
      .join('');
  }

  function addDex(mint) {
    const r = state.dexResults.find((x) => x.mint === mint);
    if (!r || settings.dex.some((t) => t.mint === mint)) return;
    if (settings.dex.length >= MAX_DEX) return toast({ signal: 'ESPERAR', title: 'Lista llena', body: `Como máximo ${MAX_DEX} memecoins. Quita alguna antes.` });
    settings.dex.push({ mint, symbol: r.symbol });
    state.dexMeta[mint] = r;
    saveSettings();
    renderDexResults();
    select(Dex.keyOf(mint));
    renderBoard();
    refreshDex({ full: false, generation: state.generation }).then(() => analyzeAll({ withAlerts: false, generation: state.generation, symbols: [Dex.keyOf(mint)] })).then(renderAll, () => {});
  }

  function removeDex(key) {
    const mint = Dex.mintOf(key);
    if (paper.trades.some((t) => t.status === 'open' && t.key === key)) {
      return toast({ signal: 'ESPERAR', title: 'Tiene una operación abierta', body: 'Véndela antes de quitar la moneda de la lista.' });
    }
    settings.dex = settings.dex.filter((t) => t.mint !== mint);
    delete state.candles[key];
    delete state.analysis[key];
    delete state.errors[key];
    if (state.selected === key) {
      state.selected = settings.symbols[0];
      settings.selected = state.selected;
      clearBacktest();
    }
    saveSettings();
    renderAll();
  }

  function dexInfoHTML(sym) {
    const m = state.dexMeta[Dex.mintOf(sym)];
    const mint = Dex.mintOf(sym);
    const expected = Dex.DEFAULT_TOKENS.find((t) => t.mint === mint);
    const mismatch = expected && m && m.symbol.toUpperCase() !== expected.symbol.toUpperCase();
    return (
      '<div class="dexinfo">' +
      (m && !m.demo
        ? `<dl class="facts">` +
          `<div><dt>Liquidez</dt><dd class="${m.liquidityUsd !== null && m.liquidityUsd < 100000 ? 'neg' : ''}">${fmtUsd(m.liquidityUsd, true)}</dd></div>` +
          `<div><dt>Capitalización</dt><dd>${fmtUsd(m.marketCap, true)}</dd></div>` +
          `<div><dt>Volumen 24 h</dt><dd>${fmtUsd(m.volume24, true)}</dd></div>` +
          `<div><dt>Creada</dt><dd>${m.createdAt ? `hace ${duration(Date.now() - m.createdAt)}` : '–'}</dd></div>` +
          `</dl>`
        : '') +
      (mismatch ? `<p class="calc__warn">DexScreener devuelve el símbolo ${esc(m.symbol)} para este contrato, no ${esc(expected.symbol)}. Comprueba el contrato antes de fiarte.</p>` : '') +
      `<p class="dexinfo__links">Contrato <code>${esc(mint)}</code>` +
      (m && m.url ? ` · <a href="${esc(m.url)}" target="_blank" rel="noopener noreferrer">Ver en DexScreener</a>` : '') +
      ` · <button type="button" class="btn btn--quiet btn--small" data-dex-remove="${esc(sym)}">Quitar de la lista</button></p></div>`
    );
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
    $('risk').value = settings.riskPct;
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
    checkTrades();
    renderPortfolio();
    renderCopy();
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
    $('copy-rpc').value = copy.rpc;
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
    const keep = allSymbols();
    for (const k of Object.keys(state.candles)) if (!keep.includes(k)) delete state.candles[k];
    for (const k of Object.keys(state.analysis)) if (!keep.includes(k)) delete state.analysis[k];
    for (const k of Object.keys(state.errors)) if (!keep.includes(k)) delete state.errors[k];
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
    state.dexCandlesAt = {};
    state.dexLoaded = false;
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
    if (isServer() && !Dex.isKey(sym)) {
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

  function bindPaper() {
    $('ticket').addEventListener('submit', buyFromTicket);
    $('ticket').addEventListener('input', (ev) => {
      if (ev.target.id !== 'risk') renderPlan();
    });
    $('t-suggest').addEventListener('click', () => {
      if (state.planSize && state.planSize.amount >= 1) {
        $('t-amount').value = Math.floor(state.planSize.amount);
        renderPlan();
      }
    });
    $('book').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-act], #book-clear');
      if (!b) return;
      if (b.id === 'book-clear') {
        if (!confirm('¿Borrar el historial de operaciones cerradas? Las abiertas se mantienen.')) return;
        paper.trades = paper.trades.filter((t) => t.status === 'open');
        savePaper();
        renderPortfolio();
      } else if (b.dataset.act === 'sell') sellTrade(b.dataset.id);
      else if (b.dataset.act === 'select' && allSymbols().includes(b.dataset.key)) select(b.dataset.key);
    });
    $('book-export').addEventListener('click', exportPaper);
    $('book-import').addEventListener('click', () => $('book-file').click());
    $('book-file').addEventListener('change', () => {
      importPaper($('book-file').files[0]);
      $('book-file').value = '';
    });
    $('book-reset').addEventListener('click', resetPaper);
    $('dex-form').addEventListener('submit', searchDex);
    $('dex-results').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-add-dex]');
      if (b) addDex(b.dataset.addDex);
    });
    $('hero').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-dex-remove]');
      if (b) removeDex(b.dataset.dexRemove);
    });
    $('btn-logout').addEventListener('click', async () => {
      try {
        await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      } finally {
        location.reload();
      }
    });
  }

  function bind() {
    $('rows').addEventListener('click', (ev) => {
      const rm = ev.target.closest('[data-remove]');
      if (rm) {
        ev.stopPropagation();
        if (Dex.isKey(rm.dataset.remove)) removeDex(rm.dataset.remove);
        else setSymbols(settings.symbols.filter((s) => s !== rm.dataset.remove));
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

    $('risk').addEventListener('input', () => {
      settings.riskPct = num($('risk').value, 0.1, 10, settings.riskPct);
      saveSettings();
      renderPlan();
    });
    bindPaper();
    bindCopy();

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
    // Las billeteras se revisan también con la pestaña en segundo plano, para avisar aunque no la estés mirando.
    if (!copyRun.busy && Date.now() >= copyRun.nextAt && (state.lastOk || Date.now() - copyRun.startedAt > 15000)) pollCopy();
    else if (Date.now() % 10000 < 1000) renderCopyStatus();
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
