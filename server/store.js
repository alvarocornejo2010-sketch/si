// Almacén de datos (SQLite integrado en Node, sin dependencias).
//
//  signals     diario: una fila por par, temporalidad y vela cerrada. Su clave primaria es lo que
//              garantiza que una vela no se procese dos veces, aunque el servicio se reinicie.
//  pair_state  estado de histéresis de los avisos por par (¿hay una entrada virtual abierta?).
//  alerts      avisos generados y su estado de entrega.
//  meta        pares clave-valor sueltos.
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS signals (
  symbol        TEXT    NOT NULL,
  interval      TEXT    NOT NULL,
  candle_time   INTEGER NOT NULL,
  score         INTEGER NOT NULL,
  signal        TEXT    NOT NULL,
  price         REAL    NOT NULL,
  age           INTEGER,
  analysis_json TEXT    NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (symbol, interval, candle_time)
);
CREATE TABLE IF NOT EXISTS pair_state (
  symbol      TEXT    NOT NULL,
  interval    TEXT    NOT NULL,
  in_pos      INTEGER NOT NULL,
  signal      TEXT    NOT NULL,
  candle_time INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (symbol, interval)
);
CREATE TABLE IF NOT EXISTS alerts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol      TEXT    NOT NULL,
  interval    TEXT    NOT NULL,
  candle_time INTEGER NOT NULL,
  event       TEXT    NOT NULL,
  signal      TEXT    NOT NULL,
  title       TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  status      TEXT    NOT NULL,
  reason      TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  sent_at     INTEGER,
  UNIQUE (symbol, interval, candle_time, event)
);
CREATE INDEX IF NOT EXISTS alerts_created ON alerts (created_at);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

class Store {
  constructor(db) {
    this.db = db;
  }

  /** Abre (o crea) la base de datos. `:memory:` sirve para pruebas. */
  static open(file) {
    let DatabaseSync;
    try {
      ({ DatabaseSync } = require('node:sqlite'));
    } catch (e) {
      throw new Error('Este servidor necesita Node 22.13 o superior (usa la base de datos SQLite integrada).');
    }
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    const store = new Store(db);
    store.migrate();
    return store;
  }

  migrate() {
    const v = this.db.prepare('PRAGMA user_version').get().user_version;
    if (v > SCHEMA_VERSION) throw new Error(`La base de datos es de una versión más nueva (${v}) que este servidor (${SCHEMA_VERSION}).`);
    this.db.exec(SCHEMA);
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  close() {
    this.db.close();
  }

  // ── estado y diario ─────────────────────────────────────────────

  getState(symbol, interval) {
    const r = this.db.prepare('SELECT in_pos, signal, candle_time FROM pair_state WHERE symbol = ? AND interval = ?').get(symbol, interval);
    return r ? { inPos: !!r.in_pos, signal: r.signal, time: r.candle_time } : null;
  }

  /** Apertura (segundos) de la última vela ya procesada para el par, o null. */
  lastProcessed(symbol, interval) {
    const r = this.db.prepare('SELECT MAX(candle_time) AS t FROM signals WHERE symbol = ? AND interval = ?').get(symbol, interval);
    return r && r.t !== null ? r.t : null;
  }

  /**
   * Guarda de forma atómica la señal de una vela, el nuevo estado y, si procede, el aviso.
   * Devuelve { inserted: false } si esa vela ya estaba procesada (no hace nada). Solo se toleran los
   * duplicados: cualquier otro error (un dato inválido, por ejemplo) revierte todo y se propaga.
   */
  saveCycle({ symbol, interval, analysis, state, alert, now }) {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const ins = db
        .prepare('INSERT INTO signals (symbol, interval, candle_time, score, signal, price, age, analysis_json, created_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (symbol, interval, candle_time) DO NOTHING')
        .run(symbol, interval, analysis.time, analysis.score, analysis.signal, analysis.price, analysis.age ?? null, JSON.stringify(analysis), now);
      if (!ins.changes) {
        db.exec('ROLLBACK');
        return { inserted: false };
      }
      db.prepare(
        `INSERT INTO pair_state (symbol, interval, in_pos, signal, candle_time, updated_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT (symbol, interval) DO UPDATE SET in_pos = excluded.in_pos, signal = excluded.signal, candle_time = excluded.candle_time, updated_at = excluded.updated_at`
      ).run(symbol, interval, state.inPos ? 1 : 0, state.signal, state.time, now);
      let alertId = null;
      if (alert) {
        const r = db
          .prepare('INSERT INTO alerts (symbol, interval, candle_time, event, signal, title, body, status, reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (symbol, interval, candle_time, event) DO NOTHING')
          .run(symbol, interval, analysis.time, alert.event, alert.signal, alert.title, alert.body, alert.status, alert.reason ?? null, now);
        alertId = r.changes ? Number(r.lastInsertRowid) : null;
      }
      db.exec('COMMIT');
      return { inserted: true, alertId };
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch (_) {
        /* ya revertido */
      }
      throw e;
    }
  }

  /** Última señal de cada par y temporalidad, con el análisis completo. */
  latestSignals() {
    const rows = this.db
      .prepare(
        `SELECT s.* FROM signals s
         JOIN (SELECT symbol, interval, MAX(candle_time) AS m FROM signals GROUP BY symbol, interval) x
           ON x.symbol = s.symbol AND x.interval = s.interval AND x.m = s.candle_time`
      )
      .all();
    return rows.map((r) => ({ symbol: r.symbol, interval: r.interval, candleTime: r.candle_time, createdAt: r.created_at, analysis: JSON.parse(r.analysis_json) }));
  }

  /** Diario de señales, de la más reciente a la más antigua (sin el análisis completo). */
  signals({ symbol, interval, limit = 100, before } = {}) {
    const where = [];
    const args = [];
    if (symbol) (where.push('symbol = ?'), args.push(symbol));
    if (interval) (where.push('interval = ?'), args.push(interval));
    if (before) (where.push('candle_time < ?'), args.push(before));
    const sql = `SELECT symbol, interval, candle_time, score, signal, price, age, created_at FROM signals ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY candle_time DESC, symbol LIMIT ?`;
    return this.db
      .prepare(sql)
      .all(...args, Math.min(500, Math.max(1, limit)))
      .map((r) => ({ symbol: r.symbol, interval: r.interval, candleTime: r.candle_time, score: r.score, signal: r.signal, price: r.price, age: r.age, createdAt: r.created_at }));
  }

  // ── avisos ──────────────────────────────────────────────────────

  recentAlerts(limit = 50, afterId = 0) {
    return this.db
      .prepare('SELECT * FROM alerts WHERE id > ? ORDER BY id DESC LIMIT ?')
      .all(afterId, Math.min(200, Math.max(1, limit)))
      .map(Store.alertRow);
  }

  /** Avisos pendientes o que fallaron al enviarse y aún admiten reintentos. */
  pendingAlerts(maxAttempts = 3) {
    return this.db
      .prepare("SELECT * FROM alerts WHERE status IN ('pending','failed') AND attempts < ? ORDER BY id")
      .all(maxAttempts)
      .map(Store.alertRow);
  }

  /** Actualiza el estado de entrega de un aviso. `attempted` cuenta un intento de envío. */
  markAlert(id, { status, reason, sentAt, attempted = true }) {
    this.db.prepare('UPDATE alerts SET status = ?, reason = ?, attempts = attempts + ?, sent_at = ? WHERE id = ?').run(status, reason ?? null, attempted ? 1 : 0, sentAt ?? null, id);
  }

  static alertRow(r) {
    return { id: r.id, symbol: r.symbol, interval: r.interval, candleTime: r.candle_time, event: r.event, signal: r.signal, title: r.title, body: r.body, status: r.status, reason: r.reason, attempts: r.attempts, createdAt: r.created_at, sentAt: r.sent_at };
  }

  // ── meta ────────────────────────────────────────────────────────

  getMeta(key) {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return r ? r.value : null;
  }

  setMeta(key, value) {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, String(value));
  }
}

module.exports = { Store, SCHEMA_VERSION };
