import { randomUUID } from 'node:crypto';
import { evaluate } from './achievementRules.js';

export class GrowthError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function validPast(value, now = new Date().toISOString()) {
  const time = Date.parse(value);
  if (!Number.isFinite(time) || time > Date.parse(now)) throw new GrowthError('时间必须有效且不晚于现在');
  return new Date(time).toISOString();
}

export function createGrowthStore({ db, clock = () => new Date().toISOString(), notify = () => {} }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS growth_facts (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, subject TEXT NOT NULL, at TEXT NOT NULL,
      end_at TEXT, data TEXT NOT NULL, historical INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS growth_unlocks (
      key TEXT PRIMARY KEY, rule_id TEXT NOT NULL, title TEXT NOT NULL, category TEXT NOT NULL,
      occurred_at TEXT NOT NULL, unlocked_at TEXT NOT NULL, reason TEXT NOT NULL,
      source_id TEXT, source_type TEXT, data TEXT NOT NULL, note TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS growth_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS growth_focus (todo_id INTEGER PRIMARY KEY, area TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS growth_stages (event_id INTEGER PRIMARY KEY, stage TEXT NOT NULL);
  `);
  const getSetting = (key, fallback) => {
    const r = db.prepare('SELECT value FROM growth_settings WHERE key=?').get(key);
    return r ? JSON.parse(r.value) : fallback;
  };
  const settings = () => ({ enabled: getSetting('enabled', true), gapDays: getSetting('gapDays', 7) });
  const facts = () => {
    // 公司档案的“已拿 offer”是上层状态：到达 offer 就说明 HR 面已经通过。
    // 历史邮件事实里 stage 常常为空，这里按事件所属公司的状态补一个只读推断，
    // 让成就规则能识别“上层状态覆盖下层状态”，但不改写原始事实。
    const inferredStages = new Map();
    try {
      const offeredCompanies = new Set(db.prepare(`
        SELECT id FROM companies
        WHERE lower(COALESCE(status,''))='offered' OR lower(COALESCE(latest_stage,''))='offered'
      `).all().map((row) => Number(row.id)));
      const rows = db.prepare(`
        SELECT e.id, e.event_type, e.status, e.start_time, e.company_id, c.status AS company_status, c.latest_stage
        FROM events e LEFT JOIN companies c ON c.id=e.company_id
      `).all();
      const latestInterview = new Map();
      const archivedOffered = new Map();
      const offeredCompaniesFromEvents = new Set();
      for (const row of rows) {
        if (row.company_id != null) {
          const key = Number(row.company_id);
          if (!archivedOffered.has(key)) {
            archivedOffered.set(key, String(row.company_status || '').toLowerCase() === 'offered'
              || String(row.latest_stage || '').toLowerCase() === 'offered');
          }
        }
        if (row.event_type === 'offer' && row.status === 'completed') offeredCompaniesFromEvents.add(Number(row.company_id));
        if (row.event_type !== 'interview') continue;
        const key = Number(row.company_id);
        const previous = latestInterview.get(key);
        const time = Date.parse(row.start_time || '') || 0;
        if (!previous || time > previous.time || (time === previous.time && Number(row.id) > Number(previous.id))) {
          latestInterview.set(key, { id: Number(row.id), time });
        }
      }
      for (const [companyId, interview] of latestInterview) {
        const offered = offeredCompanies.has(companyId)
          || offeredCompaniesFromEvents.has(companyId)
          || archivedOffered.get(companyId);
        if (offered) inferredStages.set(interview.id, 'hr');
      }
    } catch { /* 旧库或测试库没有 events/companies 时保持原始事实 */ }
    return db.prepare('SELECT * FROM growth_facts ORDER BY at,id').all().map((r) => {
      const data = JSON.parse(r.data);
      if (r.type === 'interview.completed' && data.eventId != null && !data.stage && inferredStages.has(Number(data.eventId))) {
        data.inferredStage = inferredStages.get(Number(data.eventId));
      }
      return { ...r, endAt: r.end_at, data, historical: !!r.historical };
    });
  };
  let fault = null;
  function reconcile(batch = [], { silent = false } = {}) {
    const unlocked = [];
    db.exec('SAVEPOINT growth_write');
    try {
      const put = db.prepare(`INSERT INTO growth_facts(id,type,subject,at,end_at,data,historical) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET type=excluded.type,data=excluded.data,end_at=excluded.end_at`);
      for (const f of batch) {
        if (!f.id || !f.type || !Number.isFinite(Date.parse(f.at))) throw new GrowthError('无效的业务事实');
        put.run(f.id, f.type, String(f.subject), f.at, f.endAt || null, JSON.stringify(f.data || {}), f.historical ? 1 : 0);
      }
      const current = settings();
      if (current.enabled) {
        const proposals = evaluate(facts(), current).candidates;
        const insert = db.prepare(`INSERT OR IGNORE INTO growth_unlocks
          (key,rule_id,title,category,occurred_at,unlocked_at,reason,source_id,source_type,data)
          VALUES(?,?,?,?,?,?,?,?,?,?)`);
        for (const p of proposals) {
          const r = insert.run(p.key, p.rule_id, p.title, p.category, p.occurred_at, clock(), p.reason,
            p.source_id, p.source_type, JSON.stringify(p.data));
          if (r.changes && !silent && !p.historical) unlocked.push(p);
          if (!r.changes && p.data.sources?.length) {
            const existing = db.prepare('SELECT data,occurred_at,source_id,source_type FROM growth_unlocks WHERE key=?').get(p.key);
            const original = JSON.parse(existing.data);
            const nextAt = Date.parse(p.occurred_at);
            const currentAt = Date.parse(existing.occurred_at);
            // 历史主库补齐后，「第一次」可能落到更早的真实来源上；只有更早才回填，避免覆盖正常授予快照。
            const movedEarlier = Number.isFinite(nextAt) && (!Number.isFinite(currentAt) || nextAt < currentAt);
            // 旧记录没有保存证据时补全；累计成就后来来源变多时，也要把新出现的
            // 来源 ID 补进来，保证「计数」和「可逐条跳转的来源」一致。
            const needsSources = !Array.isArray(original.sources)
              || p.data.sources.length > original.sources.length;
            if (movedEarlier || needsSources) {
              db.prepare(`UPDATE growth_unlocks SET occurred_at=?,source_id=?,source_type=?,data=? WHERE key=?`).run(
                movedEarlier ? p.occurred_at : existing.occurred_at,
                movedEarlier ? p.source_id : existing.source_id,
                movedEarlier ? p.source_type : existing.source_type,
                JSON.stringify({ ...original, sources: p.data.sources, sources_reconstructed: true }),
                p.key
              );
            }
          }
        }
      }
      db.exec('RELEASE growth_write');
      fault = null;
    } catch (e) {
      db.exec('ROLLBACK TO growth_write');
      db.exec('RELEASE growth_write');
      fault = e.message;
      throw e;
    }
    // 通知失败不影响已提交的解锁记录。
    for (const p of unlocked) { try { notify(p); } catch { /* 下次仍能查看记录 */ } }
    return unlocked;
  }
  function setSettings(patch) {
    if ('enabled' in patch && typeof patch.enabled !== 'boolean') throw new GrowthError('开关必须是布尔值');
    if ('gapDays' in patch && (!Number.isInteger(patch.gapDays) || patch.gapDays < 5 || patch.gapDays > 30)) {
      throw new GrowthError('重新开始的间隔应为 5—30 天');
    }
    for (const [key, value] of Object.entries(patch)) {
      if (!['enabled', 'gapDays'].includes(key)) throw new GrowthError('未知配置项');
    }
    const put = db.prepare('INSERT OR REPLACE INTO growth_settings(key,value) VALUES(?,?)');
    for (const [key, value] of Object.entries(patch)) put.run(key, JSON.stringify(value));
    reconcile([], { silent: true });
    return settings();
  }
  function state() {
    const evaluated = evaluate(facts(), settings());
    const history = db.prepare('SELECT * FROM growth_unlocks ORDER BY occurred_at DESC,key').all()
      .map((r) => ({ ...r, data: JSON.parse(r.data) }));
    const obtained = new Set(history.map((h) => h.rule_id));
    return { settings: settings(), stats: evaluated.stats, history, fault,
      catalog: evaluated.catalog.map((r) => ({ ...r, unlocked: obtained.has(r.id) })) };
  }
  function personal({ title, note = '', occurred_at, request_id }) {
    title = String(title || '').trim();
    if (!title || title.length > 120 || String(note).length > 2000) throw new GrowthError('请填写 1—120 字标题，体会不超过 2000 字');
    const at = validPast(occurred_at || clock(), clock());
    const id = request_id || randomUUID();
    if (typeof id !== 'string' || id.length > 120) throw new GrowthError('无效请求标识');
    return reconcile([{ id: `moment:${id}`, type: 'personal.moment', subject: id, at,
      historical: clock().slice(0, 10) !== at.slice(0, 10), data: { title, note: String(note) } }]);
  }
  function note(key, text) {
    if (typeof text !== 'string' || text.length > 2000) throw new GrowthError('体会不超过 2000 字');
    if (!db.prepare('UPDATE growth_unlocks SET note=? WHERE key=?').run(text, key).changes) throw new GrowthError('记录不存在', 404);
  }
  return { db, facts, settings, state, reconcile, setSettings, personal, note };
}
