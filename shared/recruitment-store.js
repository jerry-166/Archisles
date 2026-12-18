/**
 * 招聘来源存储层：来源表、微信群消息、待确认候选与岗位记录，统一落在客户端自己的 workbench.db。
 *
 * 设计约束（对应 docs/plans/2026-12-11-recruitment-sources-todo.md）：
 * - 多来源从第一天按表驱动：校招库（sma）和一个微信群各占 recruitment_sources 一行，
 *   每个群有自己的游标、最近同步时间和任务；加群只需要插一行，不改页面代码。
 * - 招聘明细只进 SQLite，不再写回插件的 state.json（那份 31 MB 的状态会拖慢每次落盘）。
 * - 微信群原文只在 wechat_messages 里保留 24 小时，过期后清掉正文与昵称，仅留用于去重的 server_id。
 *
 * 本模块只做存储与事务，不做筛选口径判断（学历/专业过滤在插件运行时里）。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_SCHEDULE = '2h';
export const MESSAGE_RETENTION_MS = 24 * 60 * 60 * 1000;

export const SMA_SOURCE = {
  id: 'sma',
  name: '校招库',
  kind: 'site',
  adapter: 'sma',
  config: {
    page: 'https://campus.sma-wiki.cn/campus/campus_recruit.html',
    dataBase: 'https://campus.sma-wiki.cn/campus/data/',
  },
  schema: {
    columns: ['company', 'positions', 'location', 'batch'],
    filters: ['batch', 'industry', 'location'],
    detail: ['positions', 'evaluation', 'app_link', 'source_link'],
  },
  schedule: '',
};

export const WECHAT_SCHEMA = {
  columns: ['company', 'position', 'degree_min', 'location', 'info_session_time', 'msg_time'],
  filters: ['filter_status', 'degree_min', 'has_link'],
  detail: ['raw_snippet', 'major_requirement', 'apply_url', 'info_session_time', 'source_url'],
  statuses: ['pending', 'interested', 'applied', 'ignored'],
};

export const LEGACY_WECHAT_SOURCE = {
  id: 'wechat:legacy',
  name: '微信群 · 历史导入',
  kind: 'group',
  adapter: 'wechat-legacy',
  config: { legacy: true },
  schema: WECHAT_SCHEMA,
  schedule: '',
};

const nowIso = () => new Date().toISOString();
const parseJson = (value, fallback = null) => {
  if (typeof value !== 'string' || !value) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
};
const text = (value, max = 2000) => String(value ?? '').trim().slice(0, max);

export function tableExists(db, name) {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

export function columnNames(db, table) {
  if (!tableExists(db, table)) return [];
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function ensureJobPostingsColumns(db) {
  if (!tableExists(db, 'job_postings')) {
    db.exec(`CREATE TABLE job_postings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT, company TEXT, position TEXT, degree_min TEXT, major_requirement TEXT, major_match INTEGER DEFAULT 0,
      info_session_time TEXT, location TEXT, apply_url TEXT, raw_snippet TEXT, image_url TEXT,
      filter_status TEXT DEFAULT 'kept', filter_reason TEXT, status TEXT DEFAULT 'pending', user_overridden INTEGER DEFAULT 0,
      msg_time TEXT, sender TEXT, created_at TEXT, updated_at TEXT,
      source_id TEXT NOT NULL DEFAULT '', extras_json TEXT, confidence REAL, server_id TEXT
    );`);
    return;
  }
  const columns = new Set(columnNames(db, 'job_postings'));
  const add = (name, ddl) => { if (!columns.has(name)) db.exec(`ALTER TABLE job_postings ADD COLUMN ${ddl}`); };
  add('source_id', "source_id TEXT NOT NULL DEFAULT ''");
  add('extras_json', 'extras_json TEXT');
  add('confidence', 'confidence REAL');
  add('server_id', 'server_id TEXT');
}

/**
 * 幂等建表与种子：可以重复调用；只补缺失的表/列/种子行，不动已有业务数据。
 * 旧的 job_postings（来源为空）统一归到 wechat:legacy 来源，保留历史 231 条记录。
 */
export function ensureRecruitmentSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recruitment_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'group',
      adapter TEXT NOT NULL DEFAULT 'wechat-group',
      config_json TEXT NOT NULL DEFAULT '{}',
      schema_json TEXT NOT NULL DEFAULT '{}',
      schedule TEXT NOT NULL DEFAULT '',
      cursor_json TEXT,
      last_sync_at TEXT,
      last_job_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wechat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id TEXT NOT NULL,
      server_id TEXT NOT NULL,
      msg_time TEXT,
      render_type TEXT,
      msg_type INTEGER,
      sender TEXT,
      content TEXT,
      title TEXT,
      url TEXT,
      image_url TEXT,
      record_items_json TEXT,
      fetched_at TEXT NOT NULL,
      expired INTEGER NOT NULL DEFAULT 0,
      UNIQUE(source_id, server_id)
    );
    CREATE TABLE IF NOT EXISTS recruitment_candidates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      server_id TEXT,
      fields_json TEXT NOT NULL,
      raw_snippet TEXT,
      confidence REAL,
      reason TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(source_id, message_id)
    );
  `);
  ensureJobPostingsColumns(db);
  const jobCols = new Set(columnNames(db, 'job_postings'));
  if (jobCols.has('msg_time')) db.exec('CREATE INDEX IF NOT EXISTS idx_job_postings_source_time ON job_postings(source_id, msg_time)');
  if (jobCols.has('status')) db.exec('CREATE INDEX IF NOT EXISTS idx_job_postings_source_status ON job_postings(source_id, status)');
  if (jobCols.has('message_id')) db.exec('CREATE INDEX IF NOT EXISTS idx_job_postings_source_message ON job_postings(source_id, message_id)');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_wechat_messages_fetched ON wechat_messages(fetched_at);
    CREATE INDEX IF NOT EXISTS idx_wechat_messages_source_time ON wechat_messages(source_id, msg_time);
    CREATE INDEX IF NOT EXISTS idx_candidates_source_status ON recruitment_candidates(source_id, status);
  `);

  const stamp = nowIso();
  const insertSource = db.prepare(`INSERT OR IGNORE INTO recruitment_sources
    (id, name, kind, adapter, config_json, schema_json, schedule, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`);
  insertSource.run(SMA_SOURCE.id, SMA_SOURCE.name, SMA_SOURCE.kind, SMA_SOURCE.adapter,
    JSON.stringify(SMA_SOURCE.config), JSON.stringify(SMA_SOURCE.schema), SMA_SOURCE.schedule, stamp, stamp);

  const legacyCount = db.prepare("SELECT COUNT(*) AS n FROM job_postings WHERE COALESCE(source_id,'')=''").get().n;
  if (legacyCount > 0) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("UPDATE job_postings SET source_id=? WHERE COALESCE(source_id,'')=''").run(LEGACY_WECHAT_SOURCE.id);
      insertSource.run(LEGACY_WECHAT_SOURCE.id, LEGACY_WECHAT_SOURCE.name, LEGACY_WECHAT_SOURCE.kind,
        LEGACY_WECHAT_SOURCE.adapter, JSON.stringify(LEGACY_WECHAT_SOURCE.config),
        JSON.stringify(LEGACY_WECHAT_SOURCE.schema), '', stamp, stamp);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      throw error;
    }
  }
}

/** 打开（必要时创建）招聘存储。databaseFile 指向客户端自己的 workbench.db。 */
export function createRecruitmentStore({ databaseFile, clock = nowIso, retentionMs = MESSAGE_RETENTION_MS } = {}) {
  if (!databaseFile) throw new Error('缺少数据库路径');
  mkdirSync(path.dirname(path.resolve(databaseFile)), { recursive: true });
  const db = new DatabaseSync(databaseFile);
  db.exec('PRAGMA busy_timeout = 5000;');
  ensureRecruitmentSchema(db);

  const transaction = (run) => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = run(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ } throw error; }
  };

  const smaCount = () => (tableExists(db, 'sma_postings') ? db.prepare('SELECT COUNT(*) AS n FROM sma_postings').get().n : 0);
  const smaPending = () => (tableExists(db, 'sma_postings')
    ? db.prepare("SELECT COUNT(*) AS n FROM sma_postings WHERE COALESCE(status,'pending')='pending'").get().n : 0);

  function sourceRow(id) {
    return db.prepare('SELECT * FROM recruitment_sources WHERE id=?').get(String(id || ''));
  }

  function enrichSource(row) {
    if (!row) return null;
    const isSma = row.id === 'sma';
    const count = isSma ? smaCount()
      : db.prepare('SELECT COUNT(*) AS n FROM job_postings WHERE source_id=?').get(row.id).n;
    const pending = isSma ? smaPending()
      : db.prepare("SELECT COUNT(*) AS n FROM job_postings WHERE source_id=? AND COALESCE(status,'pending')='pending'").get(row.id).n;
    const confirm = isSma ? 0 : db.prepare("SELECT COUNT(*) AS n FROM recruitment_candidates WHERE source_id=? AND status='pending'").get(row.id).n;
    const messageCount = isSma ? 0 : db.prepare('SELECT COUNT(*) AS n FROM wechat_messages WHERE source_id=? AND expired=0').get(row.id).n;
    return {
      id: row.id, name: row.name, kind: row.kind, adapter: row.adapter,
      config: parseJson(row.config_json, {}), schema: parseJson(row.schema_json, {}),
      schedule: row.schedule || '', cursor: parseJson(row.cursor_json, null),
      last_sync_at: row.last_sync_at || null, last_job: parseJson(row.last_job_json, null),
      enabled: !!row.enabled, created_at: row.created_at, updated_at: row.updated_at,
      count, pending_count: pending, confirm_count: confirm, message_count: messageCount,
    };
  }

  function listSources() {
    const rows = db.prepare('SELECT * FROM recruitment_sources').all();
    return rows.map(enrichSource).sort((left, right) => {
      const priority = (item) => (item.id === 'sma' ? 0 : item.id === 'wechat:legacy' ? 1 : 2);
      return priority(left) - priority(right)
        || String(left.created_at || '').localeCompare(String(right.created_at || ''))
        || left.id.localeCompare(right.id);
    });
  }

  function getSource(id) {
    return enrichSource(sourceRow(id));
  }

  function saveSource(input = {}) {
    const id = text(input.id, 120);
    const name = text(input.name, 120);
    if (!/^[a-z0-9][a-z0-9:@._-]{1,119}$/i.test(id)) throw new Error('来源 ID 无效');
    if (!name) throw new Error('来源名称不能为空');
    const kind = ['site', 'group', 'file'].includes(input.kind) ? input.kind : 'group';
    const adapter = text(input.adapter, 60) || (kind === 'group' ? 'wechat-group' : 'sma');
    const schedule = typeof input.schedule === 'string' ? input.schedule.trim().slice(0, 40) : DEFAULT_SCHEDULE;
    const stamp = clock();
    const existing = sourceRow(id);
    if (existing) {
      db.prepare('UPDATE recruitment_sources SET name=?, config_json=?, schema_json=?, schedule=?, updated_at=? WHERE id=?')
        .run(name, JSON.stringify(input.config ?? parseJson(existing.config_json, {})),
          JSON.stringify(input.schema ?? parseJson(existing.schema_json, {})),
          schedule || existing.schedule || '', stamp, id);
    } else {
      db.prepare(`INSERT INTO recruitment_sources
        (id, name, kind, adapter, config_json, schema_json, schedule, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
        .run(id, name, kind, adapter, JSON.stringify(input.config ?? {}),
          JSON.stringify(input.schema ?? (kind === 'group' ? WECHAT_SCHEMA : {})), schedule, stamp, stamp);
    }
    return getSource(id);
  }

  function updateSource(id, patch = {}) {
    const row = sourceRow(id);
    if (!row) throw new Error('来源不存在');
    const sets = [];
    const params = [];
    const set = (column, value) => { sets.push(`${column}=?`); params.push(value); };
    if (typeof patch.name === 'string') {
      const name = text(patch.name, 120);
      if (!name) throw new Error('来源名称不能为空');
      set('name', name);
    }
    if (typeof patch.enabled === 'boolean') set('enabled', patch.enabled ? 1 : 0);
    if (typeof patch.schedule === 'string') set('schedule', patch.schedule.trim().slice(0, 40));
    if (patch.config && typeof patch.config === 'object' && !Array.isArray(patch.config)) {
      set('config_json', JSON.stringify({ ...parseJson(row.config_json, {}), ...patch.config }));
    }
    if (Object.hasOwn(patch, 'cursor')) set('cursor_json', patch.cursor == null ? null : JSON.stringify(patch.cursor));
    if (Object.hasOwn(patch, 'last_sync_at')) set('last_sync_at', patch.last_sync_at || null);
    if (Object.hasOwn(patch, 'last_job')) set('last_job_json', patch.last_job == null ? null : JSON.stringify(patch.last_job));
    if (!sets.length) return getSource(id);
    set('updated_at', clock());
    db.prepare(`UPDATE recruitment_sources SET ${sets.join(', ')} WHERE id=?`).run(...params, id);
    return getSource(id);
  }

  function removeSource(id) {
    const key = String(id || '');
    if (key === 'sma') throw new Error('校招库是内置来源，不能删除');
    const row = sourceRow(key);
    if (!row) throw new Error('来源不存在');
    transaction(() => {
      db.prepare('DELETE FROM job_postings WHERE source_id=?').run(key);
      db.prepare('DELETE FROM recruitment_candidates WHERE source_id=?').run(key);
      db.prepare('DELETE FROM wechat_messages WHERE source_id=?').run(key);
      db.prepare('DELETE FROM recruitment_sources WHERE id=?').run(key);
    });
    return { id: key, removed: true };
  }

  /** 消息级去重：同一来源同一个 server_id 只落一次；返回真正新写入的 server_id。 */
  function insertMessages(sourceId, messages = []) {
    const stamp = clock();
    // 过期清理会保留 server_id 等待重新同步；同一 server_id 再次拉到时恢复原文并重新计时 24 小时。
    const insert = db.prepare(`INSERT INTO wechat_messages
      (source_id, server_id, msg_time, render_type, msg_type, sender, content, title, url, image_url, record_items_json, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id, server_id) DO UPDATE SET
        msg_time=excluded.msg_time, render_type=excluded.render_type, msg_type=excluded.msg_type,
        sender=excluded.sender, content=excluded.content, title=excluded.title, url=excluded.url,
        image_url=excluded.image_url, record_items_json=excluded.record_items_json,
        fetched_at=excluded.fetched_at, expired=0
      WHERE wechat_messages.expired=1`);
    const fresh = [];
    transaction(() => {
      for (const message of messages) {
        const serverId = text(message.server_id, 200);
        if (!serverId) continue;
        const result = insert.run(sourceId, serverId, message.msg_time || null, message.render_type || null,
          Number.isFinite(Number(message.msg_type)) ? Number(message.msg_type) : null,
          message.sender || null, message.content || null, message.title || null, message.url || null,
          message.image_url || null, message.record_items ? JSON.stringify(message.record_items) : null, stamp);
        if (result.changes) fresh.push(serverId);
      }
    });
    return { inserted: fresh.length, fresh };
  }

  /** 聊天记录弹窗用：按来源查未过期消息，可按 render_type 过滤；倒序取最新再按时间正序返回。 */
  function listMessages(sourceId, { types = null, limit = 200, offset = 0 } = {}) {
    const id = String(sourceId || '');
    const allRows = db.prepare('SELECT render_type, COUNT(*) AS n FROM wechat_messages WHERE source_id=? AND expired=0 GROUP BY render_type').all(id);
    const counts = {};
    let allTotal = 0;
    for (const row of allRows) {
      const key = row.render_type || 'other';
      counts[key] = (counts[key] || 0) + row.n;
      allTotal += row.n;
    }
    const list = Array.isArray(types) ? [...new Set(types.map((item) => String(item || '')))] : [];
    const useFilter = Array.isArray(types);
    const where = useFilter && list.length
      ? `source_id=? AND expired=0 AND COALESCE(render_type,'other') IN (${list.map(() => '?').join(', ')})`
      : 'source_id=? AND expired=0';
    const params = useFilter && list.length ? [id, ...list] : [id];
    const total = useFilter && !list.length
      ? 0
      : db.prepare(`SELECT COUNT(*) AS n FROM wechat_messages WHERE ${where}`).get(...params).n;
    const capped = Math.min(Math.max(1, Number(limit) || 200), 500);
    const skip = Math.max(0, Number(offset) || 0);
    const rows = total
      ? db.prepare(`SELECT * FROM wechat_messages WHERE ${where} ORDER BY COALESCE(msg_time,'') DESC, id DESC LIMIT ? OFFSET ?`).all(...params, capped, skip).reverse()
      : [];
    return {
      messages: rows.map((row) => ({
        id: row.id, server_id: row.server_id, msg_time: row.msg_time || '', render_type: row.render_type || 'other',
        msg_type: row.msg_type, sender: row.sender || '', content: row.content || '', title: row.title || '',
        url: row.url || '', image_url: row.image_url || '', record_items: parseJson(row.record_items_json, null),
        fetched_at: row.fetched_at || '', expired: !!row.expired,
      })),
      total, all_total: allTotal, has_more: total > skip + rows.length, counts,
    };
  }

  /** 写入或刷新待确认候选；已经确认/忽略的候选不会被重跑覆盖。 */
  function saveCandidates(sourceId, candidates = []) {
    const stamp = clock();
    const upsert = db.prepare(`INSERT INTO recruitment_candidates
      (source_id, message_id, server_id, fields_json, raw_snippet, confidence, reason, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      ON CONFLICT(source_id, message_id) DO UPDATE SET
        fields_json=excluded.fields_json, raw_snippet=excluded.raw_snippet, confidence=excluded.confidence,
        reason=excluded.reason, updated_at=excluded.updated_at
      WHERE recruitment_candidates.status='pending'`);
    let saved = 0;
    transaction(() => {
      for (const candidate of candidates) {
        const messageId = text(candidate.message_id, 240);
        if (!messageId) continue;
        const result = upsert.run(sourceId, messageId, text(candidate.server_id ?? candidate.message_id, 200),
          JSON.stringify(candidate.fields || candidate), text(candidate.raw_snippet, 400),
          Number.isFinite(Number(candidate.confidence)) ? Number(candidate.confidence) : null,
          text(candidate.reason, 200), stamp, stamp);
        saved += result.changes ? 1 : 0;
      }
    });
    return { saved };
  }

  function listCandidates({ sourceId, status = 'pending', limit = 100 } = {}) {
    const capped = Math.min(Math.max(1, Number(limit) || 100), 300);
    const rows = sourceId
      ? db.prepare('SELECT * FROM recruitment_candidates WHERE source_id=? AND status=? ORDER BY confidence ASC, id ASC LIMIT ?').all(sourceId, status, capped)
      : db.prepare('SELECT * FROM recruitment_candidates WHERE status=? ORDER BY confidence ASC, id ASC LIMIT ?').all(status, capped);
    return rows.map(shapeCandidate);
  }

  function shapeCandidate(row) {
    return {
      id: row.id, source_id: row.source_id, message_id: row.message_id, server_id: row.server_id,
      fields: parseJson(row.fields_json, {}), raw_snippet: row.raw_snippet || '',
      confidence: row.confidence, reason: row.reason || '', status: row.status,
      created_at: row.created_at, updated_at: row.updated_at,
    };
  }

  function getCandidate(id) {
    const row = db.prepare('SELECT * FROM recruitment_candidates WHERE id=?').get(Number(id));
    return row ? shapeCandidate(row) : null;
  }

  const POSTING_COLUMNS = ['message_id', 'company', 'position', 'degree_min', 'major_requirement', 'major_match',
    'info_session_time', 'location', 'apply_url', 'raw_snippet', 'image_url', 'filter_status', 'filter_reason',
    'status', 'user_overridden', 'msg_time', 'sender', 'extras_json', 'confidence', 'server_id'];

  function cleanPosting(sourceId, record = {}) {
    const degree = ['unlimited', 'associate', 'bachelor', 'master', 'phd'].includes(record.degree_min) ? record.degree_min : 'unlimited';
    return {
      source_id: sourceId,
      message_id: text(record.message_id ?? record.id, 240),
      company: text(record.company, 500), position: text(record.position, 2000),
      degree_min: degree, major_requirement: text(record.major_requirement, 2000),
      major_match: record.major_match ? 1 : 0,
      info_session_time: text(record.info_session_time, 100), location: text(record.location, 1000),
      apply_url: text(record.apply_url, 4096), raw_snippet: text(record.raw_snippet, 400),
      image_url: text(record.image_url, 4096),
      filter_status: text(record.filter_status, 60) || 'kept', filter_reason: text(record.filter_reason, 400),
      status: ['pending', 'interested', 'applied', 'ignored'].includes(record.status) ? record.status : 'pending',
      user_overridden: record.user_overridden ? 1 : 0,
      msg_time: text(record.msg_time, 100), sender: text(record.sender, 200),
      extras_json: JSON.stringify(record.extras && typeof record.extras === 'object' ? record.extras : {}),
      confidence: Number.isFinite(Number(record.confidence)) && record.confidence !== null && record.confidence !== undefined
        ? Number(record.confidence) : null,
      server_id: text(record.server_id ?? '', 200),
    };
  }

  function insertPosting(sourceId, record) {
    const clean = cleanPosting(sourceId, record);
    const stamp = clock();
    const existing = db.prepare('SELECT id, status, user_overridden, filter_status, filter_reason FROM job_postings WHERE source_id=? AND message_id=? ORDER BY id LIMIT 1')
      .get(sourceId, clean.message_id);
    if (existing) {
      const keepFilter = !!existing.user_overridden;
      db.prepare(`UPDATE job_postings SET company=?, position=?, degree_min=?, major_requirement=?, major_match=?,
        info_session_time=?, location=?, apply_url=?, raw_snippet=?, image_url=?,
        filter_status=?, filter_reason=?, msg_time=?, sender=?, extras_json=?, confidence=?, server_id=?, updated_at=?
        WHERE id=?`).run(
        clean.company, clean.position, clean.degree_min, clean.major_requirement, clean.major_match,
        clean.info_session_time, clean.location, clean.apply_url, clean.raw_snippet, clean.image_url,
        keepFilter ? existing.filter_status : clean.filter_status,
        keepFilter ? existing.filter_reason : clean.filter_reason,
        clean.msg_time, clean.sender, clean.extras_json, clean.confidence, clean.server_id, stamp, existing.id);
      return { id: existing.id, created: false };
    }
    const columns = ['source_id', ...POSTING_COLUMNS.filter((name) => name !== 'status' && name !== 'user_overridden'), 'status', 'user_overridden', 'created_at', 'updated_at'];
    const values = [clean.source_id, ...POSTING_COLUMNS.filter((name) => name !== 'status' && name !== 'user_overridden').map((name) => clean[name]),
      clean.status, clean.user_overridden, stamp, stamp];
    const result = db.prepare(`INSERT INTO job_postings(${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...values);
    return { id: Number(result.lastInsertRowid), created: true };
  }

  function ingestPostings(sourceId, records = []) {
    let imported = 0, updated = 0;
    transaction(() => {
      for (const record of records) {
        const result = insertPosting(sourceId, record);
        if (result.created) imported += 1; else updated += 1;
      }
    });
    return { imported, updated };
  }

  function resolveCandidate(id, outcome = {}) {
    const candidate = db.prepare('SELECT * FROM recruitment_candidates WHERE id=?').get(Number(id));
    if (!candidate) throw new Error('待确认条目不存在');
    if (candidate.status !== 'pending') throw new Error('这条候选已经处理过了');
    const action = outcome.action === 'confirm' ? 'confirm' : 'reject';
    if (action === 'reject') {
      db.prepare("UPDATE recruitment_candidates SET status='rejected', updated_at=? WHERE id=?").run(clock(), candidate.id);
      return { id: candidate.id, status: 'rejected' };
    }
    const record = { ...parseJson(candidate.fields_json, {}), ...(outcome.record || {}), message_id: candidate.message_id };
    let posting;
    transaction(() => {
      posting = insertPosting(candidate.source_id, record);
      db.prepare("UPDATE recruitment_candidates SET status='confirmed', fields_json=?, confidence=?, updated_at=? WHERE id=?")
        .run(JSON.stringify({ ...parseJson(candidate.fields_json, {}), ...(outcome.record || {}) }), record.confidence ?? candidate.confidence, clock(), candidate.id);
    });
    return { id: candidate.id, status: 'confirmed', posting };
  }

  /** 校招库明细也进 SQLite（sma_postings），按公司+批次+岗位+城市合并，不覆盖用户已改的状态。 */
  function ingestSma(rows = []) {
    if (!tableExists(db, 'sma_postings')) return { imported: 0, updated: 0 };
    db.exec('CREATE INDEX IF NOT EXISTS idx_sma_company ON sma_postings(company)');
    const stamp = clock();
    let imported = 0, updated = 0;
    transaction(() => {
      for (const raw of rows) {
        const company = text(raw.company, 500);
        const batch = text(raw.batch, 200);
        const positions = text(raw.positions ?? raw.position, 4000);
        const location = text(raw.location, 1000);
        if (!company && !positions) continue;
        const existing = db.prepare(`SELECT id FROM sma_postings WHERE company=? AND COALESCE(batch,'')=? AND COALESCE(positions,'')=? AND COALESCE(location,'')=? LIMIT 1`)
          .get(company, batch, positions, location);
        const values = [text(raw.rid, 100) || null, text(raw.full_date ?? raw.fullDate, 40) || null, company, batch,
          text(raw.industry, 200) || null, text(raw.nature, 200) || null, location, positions,
          text(raw.update_tag, 200) || null, text(raw.source_link ?? raw.sourceLink, 2048) || null,
          text(raw.app_link ?? raw.appLink, 2048) || null, text(raw.evaluation, 8000) || null, raw.is_key ?? raw.isKey ? 1 : 0];
        if (existing) {
          db.prepare(`UPDATE sma_postings SET rid=COALESCE(?,rid), full_date=COALESCE(?,full_date), industry=COALESCE(?,industry),
            nature=COALESCE(?,nature), update_tag=COALESCE(?,update_tag), source_link=COALESCE(?,source_link),
            app_link=COALESCE(?,app_link), evaluation=COALESCE(?,evaluation), is_key=?, updated_at=? WHERE id=?`)
            .run(values[0], values[1], values[4], values[5], ...values.slice(8), stamp, existing.id);
          updated += 1;
        } else {
          const result = db.prepare(`INSERT INTO sma_postings
            (rid, full_date, company, batch, industry, nature, location, positions, update_tag, source_link, app_link, evaluation, is_key, status, first_seen_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`).run(...values, stamp, stamp, stamp);
          if (Number(result.lastInsertRowid)) imported += 1;
        }
      }
    });
    return { imported, updated };
  }

  function summary() {
    const sma = smaCount();
    const wechat = db.prepare('SELECT COUNT(*) AS n FROM job_postings').get().n;
    const confirm = db.prepare("SELECT COUNT(*) AS n FROM recruitment_candidates WHERE status='pending'").get().n;
    const sources = db.prepare('SELECT COUNT(*) AS n FROM recruitment_sources').get().n;
    return { total: sma + wechat, sma, wechat, confirm, sources };
  }

  function getPosting(id) {
    const row = db.prepare('SELECT * FROM job_postings WHERE id=?').get(Number(id));
    return row ? { ...row, extras: parseJson(row.extras_json, {}) || {} } : null;
  }

  function updatePostingStatus(id, status) {
    const allowed = ['pending', 'interested', 'applied', 'ignored'];
    if (!allowed.includes(status)) throw new Error('投递状态无效');
    const result = db.prepare('UPDATE job_postings SET status=?, updated_at=? WHERE id=?').run(status, clock(), Number(id));
    if (!result.changes) throw new Error('招聘记录不存在');
    return getPosting(id);
  }

  function recoverPosting(id) {
    const result = db.prepare("UPDATE job_postings SET filter_status='kept', filter_reason='用户手动捞回', user_overridden=1, updated_at=? WHERE id=?").run(clock(), Number(id));
    if (!result.changes) throw new Error('招聘记录不存在');
    return getPosting(id);
  }

  /** 按新的学历/专业口径重算未人工改过的记录；decide 由插件传入（这里不写筛选规则）。 */
  function refilterPostings(decide) {
    const rows = db.prepare('SELECT id, degree_min, major_requirement, filter_status, filter_reason, extras_json, user_overridden FROM job_postings WHERE COALESCE(user_overridden,0)=0').all();
    const update = db.prepare('UPDATE job_postings SET filter_status=?, filter_reason=?, updated_at=? WHERE id=?');
    const stamp = clock();
    let changed = 0;
    transaction(() => {
      for (const row of rows) {
        const next = decide({ ...row, extras: parseJson(row.extras_json, {}) || {} });
        if (!next) continue;
        if (next.filter_status !== row.filter_status || next.filter_reason !== row.filter_reason) {
          update.run(next.filter_status, next.filter_reason || '', stamp, row.id);
          changed += 1;
        }
      }
    });
    return { checked: rows.length, changed };
  }

  /** 插件 state.json 里 1.4 万条旧明细先落盘归档，再从状态里移除，避免每次落盘都写 31 MB。 */
  function archiveLegacyPostings(postings = []) {
    if (!Array.isArray(postings) || !postings.length) return { count: 0, file: null };
    const stamp = clock();
    const file = path.join(path.dirname(path.resolve(databaseFile)), `recruitment-legacy-archive-${stamp.replace(/[:.]/g, '-')}.json`);
    writeFileSync(file, JSON.stringify({ archived_at: stamp, count: postings.length, rows: postings }), { encoding: 'utf8', flag: 'wx' });
    return { count: postings.length, file };
  }

  /** 原文只保留 24 小时：过期清空正文/昵称/链接，但保留 server_id 行用于去重。 */
  function cleanupMessages(reference = clock()) {
    const cutoff = new Date(Date.parse(reference) - retentionMs).toISOString();
    const result = db.prepare(`UPDATE wechat_messages SET content=NULL, title=NULL, url=NULL, sender=NULL, image_url=NULL,
      record_items_json=NULL, expired=1 WHERE fetched_at < ? AND expired=0`).run(cutoff);
    return { cleared: Number(result.changes) || 0, cutoff };
  }

  return {
    listSources, getSource, saveSource, updateSource, removeSource,
    insertMessages, listMessages, saveCandidates, listCandidates, getCandidate, resolveCandidate,
    ingestPostings, ingestSma, summary, archiveLegacyPostings, cleanupMessages,
    getPosting, updatePostingStatus, recoverPosting, refilterPostings,
    close() { try { db.close(); } catch { /* 已关闭 */ } },
  };
}