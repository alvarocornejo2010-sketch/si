/*
 * Modelos: contrato, registro, consenso y adaptador remoto.
 *
 * Un MODELO es cualquier cosa que, dada una vela cerrada, opina sobre si conviene comprar:
 *
 *   {
 *     id: 'mi-modelo',            // único
 *     name: 'Mi modelo',          // lo que ve el usuario
 *     version: '1',               // cambia cuando reentrenas
 *     kind: 'local' | 'remote',
 *     minCandles: 200,            // velas mínimas que necesita
 *     intervals?: ['1h'],         // temporalidades para las que está entrenado (por defecto, todas)
 *     predict(ctx) -> opinión | Promise<opinión>
 *   }
 *
 *   opinión = {
 *     score: -100..100,           // + favorable a comprar, - desfavorable
 *     confidence: 0..1,           // cuánto se fía el propio modelo (por defecto 0,5)
 *     reasons?: [{ label, detail }]
 *   }
 *
 *   ctx = { symbol, interval, candles, index, ind, cfg, rules, features }
 *     - index: vela cerrada que se analiza (candles[index] es la última que ve el modelo)
 *     - features: vector de js/features.js (calculado solo si el modelo lo usa)
 *     - rules: resultado de las reglas de tendencia en esa vela
 *
 * Flujo: cada modelo opina -> el consenso combina las opiniones (media ponderada por peso y
 * confianza) -> los filtros de riesgo pueden vetar la entrada -> se decide Entrar/Esperar/Evitar.
 * Un modelo que falla o tarda demasiado se descarta en esa vela sin romper nada.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./strategy.js'), require('./features.js'));
  else root.Models = factory(root.Strategy, root.Features);
})(typeof self !== 'undefined' ? self : this, function (Strategy, Features) {
  'use strict';

  const CONTRACT = 1;
  const MIN_CANDLES = 200; // la EMA200 es lo último en estar disponible
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  // ───────────────────────── Opiniones ─────────────────────────

  /** Valida y normaliza lo que devuelve un modelo. Lanza si no es utilizable. */
  function validateOpinion(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('El modelo no devolvió una opinión');
    const score = Number(raw.score);
    if (!Number.isFinite(score)) throw new Error('La puntuación del modelo no es un número');
    const conf = raw.confidence === undefined || raw.confidence === null ? 0.5 : Number(raw.confidence);
    if (!Number.isFinite(conf)) throw new Error('La confianza del modelo no es un número');
    const reasons = Array.isArray(raw.reasons)
      ? raw.reasons
          .slice(0, 8)
          .map((r) => ({ label: String((r && r.label) ?? '').slice(0, 80), detail: String((r && r.detail) ?? '').slice(0, 240) }))
          .filter((r) => r.label || r.detail)
      : [];
    return { score: clamp(score, -100, 100), confidence: clamp(conf, 0, 1), reasons };
  }

  /**
   * Consenso: media de las puntuaciones ponderada por (peso del modelo × su confianza).
   * Devuelve null si ningún modelo ha opinado.
   */
  function combine(opinions) {
    const ok = opinions.filter((o) => o.status === 'ok');
    if (!ok.length) return null;
    let num = 0;
    let den = 0;
    let wSum = 0;
    let cSum = 0;
    for (const o of ok) {
      const w = o.weight * o.confidence;
      num += w * o.score;
      den += w;
      wSum += o.weight;
      cSum += o.weight * o.confidence;
    }
    const score = den > 0 ? num / den : 0;
    const agree = score === 0 ? 0 : ok.filter((o) => o.score * score > 0).length;
    return { score, confidence: wSum > 0 ? cSum / wSum : 0, agree, total: ok.length };
  }

  /** Lista de temporalidades válidas ("15m", "1h", "4h", "1d"...) o undefined si no se restringe. */
  function normalizeIntervals(list) {
    if (!Array.isArray(list)) return undefined;
    const ok = [...new Set(list.map(String).filter((x) => /^[0-9]{1,2}[mhdw]$/.test(x)))];
    return ok.length ? ok : undefined;
  }

  /** ¿Se puede usar este modelo con velas de esa temporalidad? Un modelo entrenado con 1 h no vale para 1 d. */
  const appliesTo = (model, interval) => !Array.isArray(model.intervals) || !model.intervals.length || !interval || model.intervals.includes(interval);

  // ───────────────────────── Registro ─────────────────────────

  function createRegistry() {
    const entries = new Map();
    return {
      register(model, opts = {}) {
        if (!model || !model.id || typeof model.predict !== 'function') throw new Error('Un modelo necesita id y predict()');
        entries.set(model.id, { model, weight: opts.weight ?? 1, enabled: opts.enabled ?? true });
      },
      unregister(id) {
        entries.delete(id);
      },
      set(id, patch) {
        const e = entries.get(id);
        if (e) Object.assign(e, patch);
      },
      get: (id) => entries.get(id),
      list: () => [...entries.values()],
      clear: () => entries.clear(),
    };
  }

  /** El modelo incluido: las reglas de tendencia de js/strategy.js, vistas como un modelo más. */
  const rulesModel = {
    id: 'rules',
    name: 'Reglas de tendencia',
    version: '1',
    kind: 'local',
    minCandles: MIN_CANDLES,
    predict(ctx) {
      const r = ctx.rules;
      return {
        score: r.score,
        // En mercado lateral las reglas de tendencia fallan más: se fían menos de sí mismas.
        confidence: r.trending ? 0.8 : 0.5,
        reasons: r.factors.filter((f) => f.max).map((f) => ({ label: f.label, detail: f.detail })),
      };
    },
  };

  // ───────────────────────── Modelo remoto (HTTP) ─────────────────────────

  function timeoutError() {
    return Object.assign(new Error('Tiempo agotado'), { code: 'timeout' });
  }

  function withTimeout(promise, ms) {
    let timer;
    const t = new Promise((_, reject) => {
      timer = setTimeout(() => reject(timeoutError()), ms);
    });
    return Promise.race([promise, t]).finally(() => clearTimeout(timer));
  }

  async function fetchJson(url, init, timeoutMs, fetchImpl) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(url, { ...init, signal: ctrl ? ctrl.signal : undefined });
      if (!res.ok) {
        let detail = '';
        try {
          const b = await res.json();
          const msg = b && (b.error || b.message);
          if (msg) detail = `: ${String(msg).slice(0, 160)}`;
        } catch (_) {
          /* sin cuerpo JSON: basta con el código */
        }
        throw new Error(`HTTP ${res.status}${detail}`);
      }
      return await res.json();
    } catch (e) {
      if (e && e.name === 'AbortError') throw timeoutError();
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Adaptador para un modelo que vive en un servidor (por ejemplo, Python):
   *   POST {url}/predict  ->  { score, confidence?, reasons? }
   *   GET  {url}/health   ->  { ok, name?, version? }
   * Ver docs/MODELOS.md para el formato exacto de la petición.
   */
  function remoteModel({ id, name, url, version = 'remoto', intervals, timeoutMs = 4000, windowCandles = 300, fetchImpl }) {
    if (!/^https?:\/\//i.test(url || '')) throw new Error('La dirección del modelo debe empezar por http:// o https://');
    const base = url.replace(/\/+$/, '');
    const doFetch = fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    return {
      id,
      name: name || id,
      version,
      kind: 'remote',
      url: base,
      intervals: normalizeIntervals(intervals),
      minCandles: MIN_CANDLES,
      async predict(ctx) {
        if (!ctx.features) throw new Error('No hay features para esta vela');
        const from = Math.max(0, ctx.index + 1 - windowCandles);
        const body = {
          contract: CONTRACT,
          symbol: ctx.symbol,
          interval: ctx.interval,
          time: ctx.candles[ctx.index].time,
          featuresVersion: Features.VERSION,
          featureNames: Features.NAMES,
          features: ctx.features,
          candles: ctx.candles.slice(from, ctx.index + 1).map((c) => [c.time, c.open, c.high, c.low, c.close, c.volume]),
        };
        return fetchJson(
          `${base}/predict`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
          timeoutMs,
          doFetch
        );
      },
      /** Comprueba que el servidor responde y devuelve su nombre y versión. */
      async health() {
        return fetchJson(`${base}/health`, { method: 'GET' }, Math.min(timeoutMs, 3000), doFetch);
      },
    };
  }

  // ───────────────────────── Ejecución ─────────────────────────

  function makeCtx({ symbol, interval, candles, index, ind, cfg, rules }) {
    let features;
    let computed = false;
    return {
      symbol,
      interval,
      candles,
      index,
      ind,
      cfg,
      rules,
      get features() {
        if (!computed) {
          features = Features.featuresAt(ind, candles, index);
          computed = true;
        }
        return features;
      },
    };
  }

  async function runModel(entry, ctx, { timeoutMs, cache }) {
    const m = entry.model;
    const base = { id: m.id, name: m.name, version: m.version, kind: m.kind || 'local', weight: entry.weight, intervals: m.intervals };
    if (!appliesTo(m, ctx.interval)) return { ...base, status: 'not-applicable' };
    if (ctx.index + 1 < (m.minCandles || 0)) return { ...base, status: 'insufficient' };

    const key = m.kind === 'remote' && cache ? `${m.id}@${m.version}|${ctx.symbol}|${ctx.interval}|${ctx.candles[ctx.index].time}` : null;
    if (key && cache.has(key)) return { ...cache.get(key), weight: entry.weight, cached: true };

    const t0 = nowMs();
    try {
      const raw = await withTimeout(Promise.resolve().then(() => m.predict(ctx)), timeoutMs);
      const out = { ...base, status: 'ok', ...validateOpinion(raw), ms: Math.round(nowMs() - t0) };
      if (key) {
        cache.set(key, out);
        if (cache.size > 600) cache.delete(cache.keys().next().value); // descarta lo más antiguo
      }
      return out;
    } catch (e) {
      return { ...base, status: e && e.code === 'timeout' ? 'timeout' : 'error', error: (e && e.message) || 'Error', ms: Math.round(nowMs() - t0) };
    }
  }

  /**
   * Puntuador SÍNCRONO para el simulador: usa solo modelos locales (un modelo remoto no
   * puede simularse vela a vela en el navegador). Mismo formato que Strategy.scoreAt.
   * Si un modelo local es asíncrono: en modo estricto lanza un error (el simulador no puede
   * usarlo); en modo `lenient` lo ignora (así se calcula la antigüedad sin romper el análisis).
   */
  function syncScorer(registry, { lenient = false, interval } = {}) {
    const entries = registry
      .list()
      .filter((e) => e.enabled && e.weight > 0 && e.model.kind !== 'remote' && appliesTo(e.model, interval));
    return (ind, candles, i, cfg) => {
      const rules = Strategy.scoreAt(ind, candles, i, cfg);
      if (!rules) return null;
      const ctx = makeCtx({ candles, index: i, ind, cfg, rules });
      const ops = [];
      for (const e of entries) {
        const m = e.model;
        if (i + 1 < (m.minCandles || 0)) continue;
        try {
          const raw = m.predict(ctx);
          if (raw && typeof raw.then === 'function') {
            raw.then(null, () => {}); // evita un rechazo sin atender
            if (lenient) continue;
            throw new Error('es asíncrono y el simulador solo admite modelos síncronos');
          }
          ops.push({ ...validateOpinion(raw), weight: e.weight, status: 'ok' });
        } catch (err) {
          if (lenient) continue; // en vivo, un modelo roto simplemente no cuenta
          throw new Error(`El modelo "${m.name || m.id}" falló en el simulador: ${err.message}`);
        }
      }
      const ens = combine(ops);
      if (!ens) return null;
      const score = Math.round(ens.score);
      return { ...rules, score, signal: Strategy.decide(score, rules.blockers, cfg) };
    };
  }

  /**
   * Análisis completo de un par con todos los modelos activos (asíncrono).
   * `cache` (un Map) evita volver a preguntar a un modelo remoto por la misma vela cerrada.
   */
  async function analyze(registry, { symbol, interval, candles, cfg, cache, timeoutMs = 4000 }) {
    const index = Strategy.lastClosedIndex(candles);
    if (index < 0) return { insufficient: true };
    const ind = Strategy.indicators(candles);
    const rules = Strategy.scoreAt(ind, candles, index, cfg);
    if (!rules) return { insufficient: true };

    const ctx = makeCtx({ symbol, interval, candles, index, ind, cfg, rules });
    const active = registry.list().filter((e) => e.enabled && e.weight > 0);
    const opinions = await Promise.all(active.map((e) => runModel(e, ctx, { timeoutMs, cache })));
    const ens = combine(opinions);
    const rulesActive = active.some((e) => e.model.id === rulesModel.id);

    if (!ens) {
      // Ningún modelo ha podido opinar: se prefiere no dar señal antes que inventarla.
      return { ...rules, noModels: true, signal: 'ESPERAR', rulesScore: rules.score, score: 0, factors: rulesActive ? rules.factors : [], models: opinions, ensemble: null, summary: 'Ningún modelo ha podido opinar sobre esta vela.', age: 1 };
    }
    const score = Math.round(ens.score);
    const signal = Strategy.decide(score, rules.blockers, cfg);
    const scorer = syncScorer(registry, { lenient: true, interval });
    return {
      ...rules,
      score,
      signal,
      summary: Strategy.summarize(signal, score, rules.blockers, cfg),
      factors: rulesActive ? rules.factors : [],
      rulesScore: rules.score,
      models: opinions,
      ensemble: ens,
      age: Strategy.signalAge(ind, candles, index, signal, cfg, scorer),
    };
  }

  return { CONTRACT, validateOpinion, combine, createRegistry, rulesModel, remoteModel, syncScorer, analyze, makeCtx, withTimeout, normalizeIntervals, appliesTo };
});
