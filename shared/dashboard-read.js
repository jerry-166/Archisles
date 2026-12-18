/**
 * 求职数据只读层：主进程直接读本地 SQLite，渲染进程通过 IPC 取数，不再需要独立后端进程。
 *
 * 口径逐条对应 server 里的实现，改 SQL 前先看来源，避免两套口径：
 *   server/routes.js       /events  /companies  /companies/:id  /postings  /reminder-rules
 *   server/mailRoutes.js   /mail  /mail/messages  /mail/messages/:id  /mail/settings
 *   server/reminderAudit.js  state()（本层不调用 reconcile，只读，不改库）
 *
 * 事件水合复用 server/mailEventFacts.js 与 mailShared.js（由 scripts/snapshot-domain.mjs 快照到 domain/server/）。
 * 本层只读：连接以 readOnly 打开，任何写入都会报错，避免客户端打开时改动用户数据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hydrateEvents, eventActionTime } from '../domain/server/mailEventFacts.js';

const CONFIG_FILE = 'workbench.config.json';
const DATABASE_RELATIVE = path.join('data', 'workbench.db');
const WEB_DATABASE_RELATIVE = path.join('data', 'dashboard.db');

/**
 * 解析客户端自己的数据库位置：环境变量 → 应用目录配置文件 → 自下而上找 data/workbench.db → 兜底路径。
 * 兜底路径可以还不存在，由调用方负责从 web 端数据导入后使用。
 * 客户端永远不读写 web 端的 data/dashboard.db，后者只作为导入来源（见 resolveWebDatabase）。
 */
export function resolveDashboardDatabase({ roots = [], env = process.env, exists = fs.existsSync, readFile = fs.readFileSync, fallback = null } = {}) {
  const explicit = env.WORKBENCH_DB_PATH;
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!exists(resolved)) throw new Error(`WORKBENCH_DB_PATH 指向的数据库不存在：${resolved}`);
    return resolved;
  }
  for (const root of roots) {
    const configPath = path.join(root, CONFIG_FILE);
    if (!exists(configPath)) continue;
    let configured = null;
    try { configured = JSON.parse(readFile(configPath, 'utf8')).database; } catch { /* 配置文件损坏时继续按目录查找。 */ }
    if (typeof configured === 'string' && configured) {
      const resolved = path.resolve(root, configured);
      if (!exists(resolved)) throw new Error(`${CONFIG_FILE} 里的数据库不存在：${resolved}`);
      return resolved;
    }
  }
  for (const root of roots) {
    let directory = path.resolve(root);
    for (let depth = 0; depth < 8; depth += 1) {
      const candidate = path.join(directory, DATABASE_RELATIVE);
      if (exists(candidate)) return candidate;
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  if (fallback) return path.resolve(fallback);
  throw new Error(`未找到客户端数据库（${DATABASE_RELATIVE}）。请设置 WORKBENCH_DB_PATH，或在应用目录放 ${CONFIG_FILE} 指定 database 路径。`);
}

/**
 * 解析 web 端数据库，仅用于导入：客户端只读它，从不写入。找不到返回 null。
 * 可用 WORKBENCH_WEB_DB_PATH 显式指定（例如把 dashboard.db 放到 exe 旁边）。
 */
export function resolveWebDatabase({ roots = [], env = process.env, exists = fs.existsSync } = {}) {
  const explicit = env.WORKBENCH_WEB_DB_PATH;
  if (explicit) {
    const resolved = path.resolve(explicit);
    return exists(resolved) ? resolved : null;
  }
  for (const root of roots) {
    let directory = path.resolve(root);
    for (let depth = 0; depth < 8; depth += 1) {
      const candidate = path.join(directory, WEB_DATABASE_RELATIVE);
      if (exists(candidate)) return candidate;
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  return null;
}

/** 只读打开；WAL 库在只读连接不可用时退回普通连接（本层仍然不做任何写入）。 */
export function openDashboardDatabase(file) {
  try { return new DatabaseSync(file, { readOnly: true }); }
  catch (error) {
    if (!/readonly|read-only|unable to open/i.test(String(error.message))) throw error;
    return new DatabaseSync(file);
  }
}

const parseJson = (value) => {
  if (typeof value !== 'string' || !value) return null;
  try { return JSON.parse(value); } catch { return null; }
};

const clampLimit = (raw, fallback = 100, max = 500) => {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), max) : fallback;
};

const notFound = (message) => { const error = new Error(message); error.status = 404; return error; };

export function createDashboardReader(db) {
  const tableExists = (name) => !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const getConfig = (key, fallback) => {
    if (!tableExists('config')) return fallback;
    const row = db.prepare('SELECT value FROM config WHERE key=?').get(key);
    return row ? row.value : fallback;
  };
  const emptyAudit = () => ({ tasks: [], attempts: [], summary: { due: 0, accepted: 0, failed: 0, unknown: 0, missed: 0, on_time: 0, success_rate: null, on_time_rate: null, overdue: 0 } });

  /*
   * 融合相关的“哪两家其实是一家”判断统一放在读取层，界面只渲染结果：
   * 归一化 = NFKC + 去空白与括号等标点 + 小写；两只名字互相包含即视为疑似重复。
   * 括号写法不一致（中国建设银行（陕西省分行） / 中国建设银行陕西省分行）也能认成同一组。
   * 规则可替换，但不需要用户手动维护任何名单。
   */
  const companyKeyOf = (value) => String(value || '').normalize('NFKC')
    .replace(/[\s()[\]{}（）【】《》〈〉·.。,，、:：;；/\\\-—_]+/g, '')
    .toLowerCase();
  const companyStat = (company) => ({
    id: company.id, name: company.name, notes: company.notes || '',
    latest_stage: company.latest_stage || '', first_contact_at: company.first_contact_at || '',
    events: db.prepare('SELECT COUNT(*) AS n FROM events WHERE company_id=? OR (company_id IS NULL AND company=?)').get(company.id, company.name).n,
    messages: tableExists('mail_messages') ? db.prepare('SELECT COUNT(*) AS n FROM mail_messages WHERE company_id=?').get(company.id).n : 0,
    applications: tableExists('mail_applications') ? db.prepare('SELECT COUNT(*) AS n FROM mail_applications WHERE company_id=?').get(company.id).n : 0,
    aliases: tableExists('mail_company_aliases')
      ? db.prepare('SELECT alias_key FROM mail_company_aliases WHERE company_id=?').all(company.id).map((row) => row.alias_key)
      : []
  });
  const allCompanyStats = () => db.prepare('SELECT * FROM companies').all().map(companyStat)
    .sort((a, b) => b.events - a.events || String(a.name).length - String(b.name).length || String(a.name).localeCompare(String(b.name)));
  const looksSame = (a, b) => {
    if (!a || !b) return false;
    // 归一化后完全相同（只差括号、空格、全半角）也是同一家；比较的是两家不同公司的名字，不会误判自身
    const shorter = a.length <= b.length ? a : b;
    return shorter.length >= 2 && (a === b || a.includes(b) || b.includes(a));
  };
  // 名称相近的公司做连通分组：A~B、B~C 会让三家并成一组，避免“只看到两两重复”
  const duplicateClusters = (rows) => {
    const parent = new Map(rows.map((row) => [String(row.id), String(row.id)]));
    const find = (id) => { let current = id; while (parent.get(current) !== current) current = parent.get(current); return current; };
    const union = (a, b) => { const left = find(a); const right = find(b); if (left !== right) parent.set(right, left); };
    for (let i = 0; i < rows.length; i += 1) {
      for (let j = i + 1; j < rows.length; j += 1) {
        if (looksSame(companyKeyOf(rows[i].name), companyKeyOf(rows[j].name))) union(String(rows[i].id), String(rows[j].id));
      }
    }
    const grouped = new Map();
    for (const row of rows) {
      const root = find(String(row.id));
      if (!grouped.has(root)) grouped.set(root, []);
      grouped.get(root).push(row);
    }
    return [...grouped.values()].filter((group) => group.length > 1);
  };

  /* ------------------------------ 招聘来源（多来源，SQL 分页） ------------------------------ */

  /** 来源列表：校招库 + 每个微信群一行，读 recruitment_sources；旧库还没有这张表时退回两条虚拟来源。 */
  const recruitmentSourcesList = () => {
    const smaTable = tableExists('sma_postings');
    const smaTotal = smaTable ? db.prepare('SELECT COUNT(*) AS n FROM sma_postings').get().n : 0;
    const smaPending = smaTable ? db.prepare("SELECT COUNT(*) AS n FROM sma_postings WHERE COALESCE(status,'pending')='pending'").get().n : 0;
    const hasJob = tableExists('job_postings');
    const jobColumns = hasJob ? new Set(db.prepare('PRAGMA table_info(job_postings)').all().map((row) => row.name)) : new Set();
    const hasSource = jobColumns.has('source_id');
    const hasCandidates = tableExists('recruitment_candidates');
    const countJob = (id, extra = '') => {
      if (!hasJob) return 0;
      if (!hasSource) return db.prepare(`SELECT COUNT(*) AS n FROM job_postings${extra ? ` WHERE ${extra}` : ''}`).get().n;
      return db.prepare(`SELECT COUNT(*) AS n FROM job_postings WHERE source_id=?${extra ? ` AND ${extra}` : ''}`).get(id).n;
    };
    const confirmCount = (id) => (hasCandidates
      ? db.prepare("SELECT COUNT(*) AS n FROM recruitment_candidates WHERE source_id=? AND status='pending'").get(id).n : 0);
    const virtualLegacy = (count) => ({
      id: 'wechat:legacy', name: '微信群 · 历史导入', kind: 'group', adapter: 'wechat-legacy', config: { legacy: true },
      schema: {}, schedule: '', cursor: null, last_sync_at: null, last_job: null, enabled: true,
      count, pending_count: countJob('wechat:legacy', "COALESCE(status,'pending')='pending'"), confirm_count: 0,
      created_at: null, updated_at: null,
    });
    const virtualSma = () => ({
      id: 'sma', name: '校招库', kind: 'site', adapter: 'sma', config: {}, schema: {}, schedule: '', cursor: null,
      last_sync_at: null, last_job: null, enabled: true, count: smaTotal, pending_count: smaPending, confirm_count: 0,
      created_at: null, updated_at: null,
    });
    const rows = tableExists('recruitment_sources') ? db.prepare('SELECT * FROM recruitment_sources').all() : [];
    if (!rows.length) {
      const list = [virtualSma()];
      const legacyCount = countJob('wechat:legacy');
      if (legacyCount) list.push(virtualLegacy(legacyCount));
      return list;
    }
    const list = rows.map((row) => {
      const isSma = row.id === 'sma';
      return {
        id: row.id, name: row.name, kind: row.kind, adapter: row.adapter,
        config: parseJson(row.config_json) || {}, schema: parseJson(row.schema_json) || {},
        schedule: row.schedule || '', cursor: parseJson(row.cursor_json), last_sync_at: row.last_sync_at || null,
        last_job: parseJson(row.last_job_json), enabled: !!row.enabled,
        created_at: row.created_at, updated_at: row.updated_at,
        count: isSma ? smaTotal : countJob(row.id),
        pending_count: isSma ? smaPending : countJob(row.id, "COALESCE(status,'pending')='pending'"),
        confirm_count: isSma ? 0 : confirmCount(row.id),
      };
    });
    if (hasSource && !list.some((item) => item.id === 'wechat:legacy')) {
      const legacyCount = countJob('wechat:legacy');
      if (legacyCount) list.push(virtualLegacy(legacyCount));
    }
    const priority = (item) => (item.id === 'sma' ? 0 : item.id === 'wechat:legacy' ? 1 : 2);
    return list.sort((a, b) => priority(a) - priority(b)
      || String(a.created_at || '').localeCompare(String(b.created_at || '')) || a.id.localeCompare(b.id));
  };

  /** 微信群/历史导入（job_postings）：筛选、排序、分页全在 SQL 里做，渲染进程只拿一页与 facets。 */
  const jobPostingQuery = (sourceId, { status, filter, degree, link, keyword, from, to, page, size } = {}) => {
    const emptyFacets = { status: {}, filter: {}, degree: {}, link: { yes: 0, no: 0 }, days: {} };
    const empty = { source: sourceId, rows: [], total: 0, page: 1, pages: 1, size: 30, facets: emptyFacets };
    if (!tableExists('job_postings')) return empty;
    const columns = new Set(db.prepare('PRAGMA table_info(job_postings)').all().map((row) => row.name));
    const hasSource = columns.has('source_id');
    if (!hasSource && sourceId !== 'wechat:legacy' && sourceId !== 'postings') return empty;
    const base = [];
    const baseParams = [];
    if (hasSource) { base.push('source_id = ?'); baseParams.push(sourceId); }
    const keywordText = String(keyword || '').trim();
    if (keywordText) {
      base.push("(company LIKE ? OR position LIKE ? OR COALESCE(location,'') LIKE ? OR COALESCE(raw_snippet,'') LIKE ?)");
      for (let index = 0; index < 4; index += 1) baseParams.push(`%${keywordText}%`);
    }
    const where = [...base];
    const params = [...baseParams];
    if (status) { where.push("COALESCE(status,'pending') = ?"); params.push(status); }
    if (filter) { where.push("COALESCE(filter_status,'') = ?"); params.push(filter); }
    if (degree) { where.push("COALESCE(degree_min,'') = ?"); params.push(degree); }
    if (link === 'yes') where.push("COALESCE(TRIM(apply_url),'') <> ''");
    if (link === 'no') where.push("COALESCE(TRIM(apply_url),'') = ''");
    const timeExpr = columns.has('msg_time') && columns.has('created_at')
      ? "substr(COALESCE(msg_time, created_at,''),1,10)"
      : columns.has('msg_time') ? "substr(COALESCE(msg_time,''),1,10)" : "''";
    if (from) { where.push(`${timeExpr} >= ?`); params.push(from); }
    if (to) { where.push(`${timeExpr} <= ?`); params.push(to); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db.prepare(`SELECT COUNT(*) AS n FROM job_postings ${clause}`).get(...params).n;
    const pageSize = clampLimit(size, 30, 100);
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const current = Math.min(Math.max(1, Number(page) || 1), pages);
    const wanted = ['id', 'message_id', 'company', 'position', 'degree_min', 'major_requirement', 'info_session_time',
      'location', 'apply_url', 'raw_snippet', 'image_url', 'filter_status', 'filter_reason', 'status', 'user_overridden',
      'msg_time', 'sender', 'created_at', 'updated_at', 'confidence', 'extras_json', 'source_id', 'server_id'];
    const select = wanted.filter((name) => columns.has(name)).join(', ') || '*';
    const order = columns.has('msg_time') && columns.has('created_at')
      ? "COALESCE(msg_time, created_at,'') DESC, id DESC" : 'id DESC';
    const rows = db.prepare(`SELECT ${select} FROM job_postings ${clause} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (current - 1) * pageSize)
      .map((row) => ({ ...row, extras: parseJson(row.extras_json) || null }));
    const baseClause = base.length ? `WHERE ${base.join(' AND ')}` : '';
    const facetWhere = (extra) => `${baseClause}${base.length ? ' AND ' : 'WHERE '}${extra}`;
    const statusCounts = Object.fromEntries(db.prepare(`SELECT COALESCE(status,'pending') AS s, COUNT(*) AS n FROM job_postings ${baseClause} GROUP BY s`)
      .all(...baseParams).map((row) => [row.s, row.n]));
    const filterCounts = Object.fromEntries(db.prepare(`SELECT COALESCE(filter_status,'') AS v, COUNT(*) AS n FROM job_postings ${baseClause} GROUP BY v`)
      .all(...baseParams).map((row) => [row.v, row.n]));
    const degreeCounts = Object.fromEntries(db.prepare(`SELECT COALESCE(degree_min,'') AS v, COUNT(*) AS n FROM job_postings ${facetWhere("COALESCE(degree_min,'') <> ''")} GROUP BY v`)
      .all(...baseParams).map((row) => [row.v, row.n]));
    const linkRow = db.prepare(`SELECT SUM(CASE WHEN COALESCE(TRIM(apply_url),'') <> '' THEN 1 ELSE 0 END) AS yes, COUNT(*) AS total FROM job_postings ${baseClause}`)
      .get(...baseParams) || {};
    const days = Object.fromEntries(db.prepare(`SELECT ${timeExpr} AS d, COUNT(*) AS n FROM job_postings ${facetWhere(`${timeExpr} <> ''`)} GROUP BY d ORDER BY d LIMIT 400`)
      .all(...baseParams).map((row) => [row.d, row.n]));
    const yes = Number(linkRow.yes) || 0;
    return {
      source: sourceId, rows, total, page: current, pages, size: pageSize,
      facets: { status: statusCounts, filter: filterCounts, degree: degreeCounts,
        link: { yes, no: (Number(linkRow.total) || 0) - yes }, days },
    };
  };

  /** 校招库（sma_postings）：一万四千多条，不能整表塞给渲染进程，按条件在库里筛、分页、聚合 facets。 */
  const smaPostingQuery = ({ status, batch, industry, location, keyword, from, to, page, size } = {}) => {
    if (!tableExists('sma_postings')) return { source: 'sma', rows: [], total: 0, page: 1, pages: 1, size: 30, facets: { status: {}, batch: [], industry: [], location: [], days: {} } };
    const keywordText = String(keyword || '').trim();
    const base = [];
    const baseParams = [];
    if (keywordText) {
      base.push('(company LIKE ? OR positions LIKE ? OR location LIKE ? OR evaluation LIKE ? OR batch LIKE ?)');
      for (let index = 0; index < 5; index += 1) baseParams.push(`%${keywordText}%`);
    }
    const where = [...base];
    const params = [...baseParams];
    if (status) { where.push("COALESCE(status,'pending') = ?"); params.push(status); }
    if (batch) { where.push('batch = ?'); params.push(batch); }
    if (industry) { where.push('industry = ?'); params.push(industry); }
    if (location) { where.push('location = ?'); params.push(location); }
    if (from) { where.push("COALESCE(full_date,'') >= ?"); params.push(from); }
    if (to) { where.push("COALESCE(full_date,'') <= ?"); params.push(to); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db.prepare(`SELECT COUNT(*) AS n FROM sma_postings ${clause}`).get(...params).n;
    const pageSize = clampLimit(size, 30, 100);
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const current = Math.min(Math.max(1, Number(page) || 1), pages);
    const rows = db.prepare(`SELECT id, rid, full_date, company, batch, industry, nature, location, positions, update_tag, source_link, app_link, evaluation, is_key, status
      FROM sma_postings ${clause} ORDER BY COALESCE(full_date,'') DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (current - 1) * pageSize);
    const baseClause = base.length ? `WHERE ${base.join(' AND ')}` : '';
    const statusCounts = Object.fromEntries(db.prepare(`SELECT COALESCE(status,'pending') AS s, COUNT(*) AS n FROM sma_postings ${baseClause} GROUP BY s`).all(...baseParams).map((row) => [row.s, row.n]));
    const facet = (column, limit) => db.prepare(`SELECT ${column} AS v, COUNT(*) AS n FROM sma_postings ${baseClause}${base.length ? ' AND' : ' WHERE'} COALESCE(${column},'') <> '' GROUP BY v ORDER BY n DESC LIMIT ?`).all(...baseParams, limit);
    const days = Object.fromEntries(db.prepare(`SELECT substr(COALESCE(full_date,''),1,10) AS d, COUNT(*) AS n FROM sma_postings ${baseClause}${base.length ? ' AND' : ' WHERE'} COALESCE(full_date,'') <> '' GROUP BY d ORDER BY d LIMIT 400`).all(...baseParams).map((row) => [row.d, row.n]));
    return {
      source: 'sma', rows, total, page: current, pages, size: pageSize,
      facets: { status: statusCounts, batch: facet('batch', 40), industry: facet('industry', 30), location: facet('location', 60), days },
    };
  };

  return {
    /** 收件箱只用 pending 与 jobs；客户端本轮不跑邮件同步，所以 jobs 恒为空。 */
    mail() {
      const pending = db.prepare("SELECT id,subject,sender,received_at,reason,application_id,candidate FROM mail_messages WHERE state='pending' ORDER BY received_at DESC")
        .all().map((row) => ({ ...row, candidate: parseJson(row.candidate) }));
      return { pending, jobs: [] };
    },
    messages({ state, limit, offset } = {}) {
      let sql = 'SELECT m.id, m.received_at, m.sender, m.subject, m.state, m.reason, m.application_id, m.company_id, m.candidate, c.name AS company'
        + ' FROM mail_messages m LEFT JOIN companies c ON c.id = m.company_id';
      const params = [];
      if (state) { sql += ' WHERE m.state=?'; params.push(String(state)); }
      sql += ' ORDER BY m.received_at DESC, m.rowid DESC LIMIT ? OFFSET ?';
      params.push(clampLimit(limit, 200, 500), Math.max(0, Number.parseInt(offset, 10) || 0));
      const rows = db.prepare(sql).all(...params).map(({ candidate, ...rest }) => ({ ...rest, candidate: parseJson(candidate) }));
      return { rows };
    },
    message(id) {
      const row = db.prepare('SELECT * FROM mail_messages WHERE id=?').get(String(id));
      if (!row) throw notFound('邮件不存在');
      return { ...row, candidate: parseJson(row.candidate) };
    },
    mailSettings() {
      const settings = {
        host: getConfig('imap_host', 'imap.qq.com'),
        port: Number(getConfig('imap_port', 993)),
        user: getConfig('imap_user', ''),
        folder: getConfig('imap_folder', 'INBOX'),
        excludeSelf: getConfig('mail_exclude_self', 'true') !== 'false',
        autoSync: getConfig('mail_auto_sync', 'false') === 'true'
      };
      return { ...settings, auth_set: !!getConfig('imap_auth_code', '') };
    },
    events({ from, to, type, status } = {}) {
      if ([from, to].some((value) => value && !Number.isFinite(Date.parse(value)))) throw new Error('时间格式无效');
      let sql = 'SELECT * FROM events WHERE 1=1';
      const params = [];
      if (type) { sql += ' AND event_type = ?'; params.push(type); }
      if (status) { sql += ' AND status = ?'; params.push(status); }
      const stages = tableExists('growth_stages')
        ? new Map(db.prepare('SELECT event_id,stage FROM growth_stages').all().map(row => [row.event_id, row.stage])) : new Map();
      return hydrateEvents(db, db.prepare(sql).all(...params))
        .map(row => ({ ...row, confirmedStage: stages.get(row.id) || '' }))
        .filter((event) => (!from || Date.parse(eventActionTime(event)) >= Date.parse(from)) && (!to || Date.parse(eventActionTime(event)) <= Date.parse(to)))
        .sort((a, b) => (Date.parse(eventActionTime(a)) || Infinity) - (Date.parse(eventActionTime(b)) || Infinity));
    },
    companies() {
      const rows = db.prepare("SELECT * FROM companies ORDER BY COALESCE(first_contact_at,'') DESC").all();
      if (tableExists('career_archive')) {
        const ids = new Set(db.prepare('SELECT company_id FROM career_archive').all().map(row => row.company_id));
        for (const company of rows) company.archived = ids.has(company.id);
      }
      // 别名是公司档案自己的事实（邮件抽取也用它），一次查全再分组，避免 N+1。
      if (!tableExists('mail_company_aliases')) return rows.map((row) => ({ ...row, aliases: [] }));
      const byCompany = new Map();
      for (const alias of db.prepare('SELECT alias_key, company_id FROM mail_company_aliases').all()) {
        const key = String(alias.company_id);
        if (!byCompany.has(key)) byCompany.set(key, []);
        byCompany.get(key).push(alias.alias_key);
      }
      return rows.map((row) => ({ ...row, aliases: byCompany.get(String(row.id)) || [] }));
    },
    company(id) {
      const company = db.prepare('SELECT * FROM companies WHERE id=?').get(String(id));
      if (!company) throw notFound('公司不存在');
      company.marks = tableExists('career_marks') ? db.prepare('SELECT * FROM career_marks WHERE company_id=? ORDER BY marked_at DESC').all(company.id) : [];
      company.positions = tableExists('mail_applications') ? db.prepare('SELECT position,batch FROM mail_applications WHERE company_id=?').all(company.id) : [];
      company.events = hydrateEvents(db, db.prepare('SELECT * FROM events WHERE company_id=? ORDER BY start_time').all(company.id));
      company.aliases = tableExists('mail_company_aliases')
        ? db.prepare('SELECT alias_key FROM mail_company_aliases WHERE company_id=? ORDER BY alias_key').all(company.id).map((row) => row.alias_key)
        : [];
      return company;
    },
    /**
     * 添加公司前的重名检查：同时比已有公司名、归一化后的公司名、别名表，
     * 再列出名称相近的公司让用户自己判断要不要先融合。规则与写入层同一套归一化。
     */
    companyNameCheck({ name } = {}) {
      const finalName = String(name || '').trim();
      const empty = { name: finalName, exact: null, sameKey: null, alias: null, similar: [] };
      if (!finalName) return empty;
      const key = finalName.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
      const rows = db.prepare('SELECT id,name FROM companies').all();
      const exact = rows.find((row) => row.name === finalName) || null;
      const sameKey = rows.find((row) => row.name !== finalName && companyKeyOf(row.name) === companyKeyOf(finalName)) || null;
      const alias = tableExists('mail_company_aliases')
        ? db.prepare('SELECT a.alias_key, a.company_id, c.name FROM mail_company_aliases a JOIN companies c ON c.id=a.company_id WHERE a.alias_key=?').get(key) || null
        : null;
      const similar = rows
        .filter((row) => row.name !== finalName && looksSame(companyKeyOf(row.name), companyKeyOf(finalName)))
        .slice(0, 6);
      return { name: finalName, exact, sameKey, alias, similar };
    },

    /** 融合前先给用户看两边各有多少：日程、关联邮件、岗位流程、现有别名，外加名称相近的候选。 */
    companyMergePreview({ source, target } = {}) {
      const get = (id) => {
        const company = db.prepare('SELECT * FROM companies WHERE id=?').get(String(id));
        if (!company) throw notFound('公司不存在');
        return companyStat(company);
      };
      const sourceStats = get(source);
      const targetStats = get(target);
      const keys = [companyKeyOf(sourceStats.name), companyKeyOf(targetStats.name)];
      const related = allCompanyStats()
        .filter((company) => company.id !== sourceStats.id && company.id !== targetStats.id)
        .filter((company) => keys.some((key) => looksSame(companyKeyOf(company.name), key)))
        .slice(0, 6);
      return { source: sourceStats, target: targetStats, related };
    },

    /** 疑似重复的公司组：按归一化名称的包含关系做连通分组，保留方取日程最多的一家。 */
    companyDuplicates({ limit } = {}) {
      return duplicateClusters(allCompanyStats())
        .map((group) => ({ keep: group[0], others: group.slice(1) }))
        .sort((a, b) => b.keep.events - a.keep.events || b.others.length - a.others.length)
        .slice(0, clampLimit(limit, 20, 60));
    },

    /**
     * 融合弹窗要用的整组公司：传任意几家进来，自动扩展到它们所在的重复组，
     * 这样「上面两条 + 下面一条」能在一个弹窗里一起勾选、一起决定保留谁，不会只融一半。
     */
    companyMergeGroup({ ids, keep } = {}) {
      // 空串不能落到 Number('')===0，否则缺参数会被当成「公司 0」
      const wanted = String(ids || '').split(',').map((value) => value.trim()).filter(Boolean)
        .map((value) => Number(value)).filter((value) => Number.isFinite(value));
      if (!wanted.length) throw new Error('缺少公司参数');
      const rows = allCompanyStats();
      const cluster = duplicateClusters(rows).find((group) => group.some((row) => wanted.includes(row.id)));
      const members = (cluster || rows.filter((row) => wanted.includes(row.id)))
        .slice()
        .sort((a, b) => b.events - a.events || String(a.name).length - String(b.name).length);
      if (members.length < 2) throw new Error('至少需要两家公司才能融合');
      // 从详情页或拖拽进来时用户已经指定了保留方，别被「日程最多」改掉
      const hint = Number(keep);
      const keepId = members.some((row) => row.id === hint) ? hint : members[0].id;
      return { members, keepId, suggested: !!cluster };
    },
    postings({ filter_status, status, company } = {}) {
      let sql = 'SELECT * FROM job_postings WHERE 1=1';
      const params = [];
      if (filter_status) { sql += ' AND filter_status = ?'; params.push(filter_status); }
      if (status) { sql += ' AND status = ?'; params.push(status); }
      if (company) { sql += ' AND company LIKE ?'; params.push(`%${company}%`); }
      sql += ' ORDER BY COALESCE(info_session_time, msg_time, created_at) DESC';
      return db.prepare(sql).all(...params);
    },
    recruitmentSources() {
      return recruitmentSourcesList();
    },
    /**
     * 招聘页统一列表接口（查询下推 SQL）：来源 → 校招库走 sma_postings，微信群/历史导入走 job_postings，
     * 同一次请求返回当前页 + total + facets（含按天分布，日期选择器用）。
     */
    recruitmentComparison({ source, page } = {}) {
      if (!recruitmentSourcesList().some(item => item.id === source && item.adapter === 'wechat-group')) {
        throw new Error('请选择一个已接入的微信群');
      }
      const fetch = id => db.prepare(`SELECT message_id, server_id, company, position, location, apply_url, raw_snippet
        FROM job_postings WHERE source_id=? ORDER BY id DESC`).all(id);
      const left = fetch('wechat:legacy');
      const right = fetch(source);
      const clean = value => String(value || '').normalize('NFKC').trim();
      const index = (list, key) => {
        const map = new Map();
        for (const row of list) {
          const value = key(row);
          if (value) map.set(value, map.has(value) ? null : row);
        }
        return map;
      };
      const used = new Set();
      const pairs = new Map();
      for (const key of [row => clean(row.server_id || row.message_id), row => clean(row.raw_snippet)]) {
        const a = index(left, key);
        const b = index(right, key);
        for (const [value, row] of a) {
          const other = b.get(value);
          if (row && other && !pairs.has(row) && !used.has(other)) {
            pairs.set(row, other);
            used.add(other);
          }
        }
      }
      const fields = ['company', 'position', 'location', 'apply_url'];
      const rows = left.map(a => {
        const b = pairs.get(a);
        const diff = b ? fields.filter(key => clean(a[key]) !== clean(b[key])) : [];
        return { a, b, diff };
      });
      for (const b of right) if (!used.has(b)) rows.push({ b, diff: [] });
      const rank = row => row.diff.length ? 0 : !row.a || !row.b ? 1 : 2;
      rows.sort((a, b) => rank(a) - rank(b));
      const current = Math.max(1, Math.min(Number.parseInt(page, 10) || 1, Math.ceil(rows.length / 20)));
      return { total: rows.length, paired: pairs.size, changed: rows.filter(row => row.diff.length).length,
        page: current, rows: rows.slice((current - 1) * 20, current * 20) };
    },
    recruitmentPostings(query = {}) {
      const source = String(query.source || '').trim() || (recruitmentSourcesList()[0]?.id || 'sma');
      if (source === 'sma') return smaPostingQuery(query);
      return jobPostingQuery(source, query);
    },
    opportunitySearch({ q }) {
      const rows = [];
      if (!String(q || '').trim()) return rows;
      for (const kind of ['posting','sma']) {
        const table = kind === 'sma' ? 'sma_postings' : 'job_postings';
        if (!tableExists(table)) continue;
        const field = kind === 'sma' ? 'positions' : 'position';
        const sql = "SELECT id,company," + field + " AS position FROM " + table +
          " WHERE instr(lower(COALESCE(company,'')||' '||COALESCE(" + field + ",'')),lower(?))>0 ORDER BY id DESC LIMIT 8";
        for (const row of db.prepare(sql).all(String(q).slice(0,200))) rows.push({ ...row,kind });
      }
      return rows;
    },
    analysisReference({sourceId, serverId}) {
      return db.prepare('SELECT company,position,location,apply_url FROM job_postings WHERE source_id=? AND server_id=? ORDER BY id').all(sourceId,serverId);
    },
    opportunity({ kind, id }) {
      const table = kind === 'sma' ? 'sma_postings' : 'job_postings';
      return tableExists(table) ? db.prepare('SELECT * FROM '+table+' WHERE id=?').get(Number(id)) || null : null;
    },
    smaPostings(query = {}) {
      return smaPostingQuery(query);
    },

    reminderRules() {
      return db.prepare('SELECT * FROM reminder_rules ORDER BY event_type, offset_minutes').all();
    },
    /** 学习资料：客户端只读这张表，目录扫描与归组由学习资料插件负责。 */
    materials() {
      if (!tableExists('materials')) return [];
      return db.prepare('SELECT * FROM materials ORDER BY COALESCE(updated_at, \'\') DESC').all();
    },
    /** 成长档案：footprint 来自 growth_facts，成就来自 growth_unlocks。 */
    growthFacts({ limit } = {}) {
      if (!tableExists('growth_facts')) return [];
      return db.prepare('SELECT * FROM growth_facts ORDER BY at DESC LIMIT ?').all(clampLimit(limit, 120, 500))
        .map((row) => ({ ...row, data: parseJson(row.data) }));
    },
    growthUnlocks() {
      if (!tableExists('growth_unlocks')) return [];
      return db.prepare('SELECT * FROM growth_unlocks ORDER BY COALESCE(unlocked_at, occurred_at, \'\') DESC').all()
        .map((row) => ({ ...row, data: parseJson(row.data) }));
    },
    /** 与 server/routes.js GET /top-todos 同口径：active 按 P0→P1→P2、组内 (sort_order,id)；done 沉底按 done_at 降序。 */
    topTodos() {
      if (!tableExists('top_todos')) return [];
      const todos = db.prepare(`SELECT * FROM top_todos ORDER BY
         CASE WHEN status='done' THEN 1 ELSE 0 END,
         CASE WHEN status='active' THEN CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END END,
         CASE WHEN status='done' THEN done_at END DESC,
         CASE WHEN status='active' THEN sort_order END,
         CASE WHEN status='active' THEN id END`).all();
      const byTodo = new Map();
      if (tableExists('top_todo_items')) {
        for (const item of db.prepare('SELECT * FROM top_todo_items ORDER BY id ASC').all()) {
          if (!byTodo.has(item.todo_id)) byTodo.set(item.todo_id, []);
          byTodo.get(item.todo_id).push(item);
        }
      }
      const focus = new Map(tableExists('growth_focus') ? db.prepare('SELECT * FROM growth_focus').all().map((row) => [row.todo_id, row.area]) : []);
      const sources = tableExists('task_sources') ? new Map(db.prepare('SELECT * FROM task_sources').all().map(row => [row.todo_id, row])) : new Map();
      for (const todo of todos) {
        if (sources.has(todo.id)) todo.origin = sources.get(todo.id);
        todo.items = byTodo.get(todo.id) || [];
        // 成长领域只在用户显式指定时返回；不再按名字猜（推断命中率极低，标签只会变成噪音）。
        const area = focus.get(todo.id) || '';
        todo.growth = { mode: area || 'none', area };
      }
      return todos;
    },
    /** 与 server/routes.js GET /daily 同口径：按日期降序分组，天内按 sort_order 升序；只有备注没有条目的日期不出现。 */
    daily() {
      if (!tableExists('daily_entries')) return [];
      const notes = {};
      if (tableExists('daily_days')) for (const day of db.prepare('SELECT * FROM daily_days').all()) notes[day.entry_date] = day.note;
      const entries = db.prepare('SELECT * FROM daily_entries ORDER BY entry_date DESC, sort_order ASC, id ASC').all();
      const out = [];
      const byDate = new Map();
      for (const entry of entries) {
        if (!byDate.has(entry.entry_date)) {
          const day = { date: entry.entry_date, note: notes[entry.entry_date] || '', entries: [] };
          byDate.set(entry.entry_date, day);
          out.push(day);
        }
        byDate.get(entry.entry_date).entries.push(entry);
      }
      // 客户端补充：只有备注、还没有便签的日期也列出来，否则在页面上写的小注脚会看不到。
      const noteOnly = Object.keys(notes)
        .filter((date) => notes[date] && !byDate.has(date))
        .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
        .map((date) => ({ date, note: notes[date], entries: [] }));
      return [...out, ...noteOnly].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    },
    weekNotes() {
      if (!tableExists('weekly_notes')) return {};
      return Object.fromEntries(db.prepare('SELECT * FROM weekly_notes').all().map((row) => [row.week_key, row.note]));
    },
    /** 与 server/reminderAudit.js 的 state() 同 SQL，但不做 reconcile：提醒调度仍属于服务端，客户端只读快照。 */
    reminderAudit() {
      if (!tableExists('reminder_tasks') || !tableExists('reminder_attempts')) return emptyAudit();
      const now = new Date().toISOString();
      const rows = db.prepare(`SELECT t.*,COALESCE(e.company,json_extract(t.event_snapshot,'$.company')) AS company,COALESCE(e.position,json_extract(t.event_snapshot,'$.position')) AS position FROM reminder_tasks t LEFT JOIN events e ON e.id=t.event_id ORDER BY t.due_at DESC LIMIT 300`).all();
      const totals = db.prepare("SELECT state,COUNT(*) AS count FROM reminder_tasks WHERE due_at<=? AND superseded_by IS NULL AND state NOT IN ('cancelled','skipped') GROUP BY state").all(now);
      const counts = Object.fromEntries(totals.map((row) => [row.state, row.count]));
      const due = totals.reduce((sum, row) => sum + row.count, 0);
      const onTime = db.prepare("SELECT COUNT(*) AS n FROM reminder_tasks WHERE due_at<=? AND superseded_by IS NULL AND state='accepted' AND julianday(finished_at)<=julianday(due_at)+60.0/86400").get(now).n;
      const attempts = db.prepare("SELECT a.*,t.channel,t.event_id,COALESCE(e.company,json_extract(t.event_snapshot,'$.company')) AS company FROM reminder_attempts a JOIN reminder_tasks t ON t.id=a.task_id LEFT JOIN events e ON e.id=t.event_id ORDER BY a.started_at DESC LIMIT 300").all();
      return {
        tasks: rows.map((task) => {
          const snapshot = parseJson(task.event_snapshot) || {};
          const companies = [...new Set((snapshot.shared_members || []).map((member) => member.company))];
          return { ...task, event_snapshot: undefined, company: companies.length ? companies.join(' / ') : task.company,
            overdue: !task.superseded_by && task.state === 'scheduled' && Date.parse(task.due_at) < Date.parse(now) - 60000 };
        }),
        attempts,
        summary: { due, accepted: counts.accepted || 0, failed: counts.failed || 0, unknown: counts.unknown || 0, missed: counts.missed || 0, on_time: onTime,
          success_rate: due ? (counts.accepted || 0) / due : null, on_time_rate: due ? onTime / due : null,
          overdue: db.prepare("SELECT COUNT(*) AS n FROM reminder_tasks WHERE superseded_by IS NULL AND state='scheduled' AND due_at<?").get(new Date(Date.parse(now) - 60000).toISOString()).n }
      };
    }
  };
}

const ROUTES = [
  [/^\/mail$/, (reader) => reader.mail()],
  [/^\/mail\/messages$/, (reader, query) => reader.messages(query)],
  [/^\/mail\/messages\/([^/]+)$/, (reader, query, match) => reader.message(decodeURIComponent(match[1]))],
  [/^\/mail\/settings$/, (reader) => reader.mailSettings()],
  [/^\/events$/, (reader, query) => reader.events(query)],
  [/^\/companies$/, (reader) => reader.companies()],
  [/^\/companies-merge\/preview$/, (reader, query) => reader.companyMergePreview(query)],
  [/^\/companies-merge\/duplicates$/, (reader, query) => reader.companyDuplicates(query)],
  [/^\/companies-merge\/group$/, (reader, query) => reader.companyMergeGroup(query)],
  [/^\/companies-merge\/name-check$/, (reader, query) => reader.companyNameCheck(query)],
  [/^\/companies\/([^/]+)$/, (reader, query, match) => reader.company(decodeURIComponent(match[1]))],
  [/^\/analysis-reference$/, (reader, query) => reader.analysisReference(query)],
  [/^\/opportunity-search$/, (reader, query) => reader.opportunitySearch(query)],
  [/^\/opportunity$/, (reader, query) => reader.opportunity(query)],
  [/^\/postings$/, (reader, query) => reader.postings(query)],
  [/^\/sma-postings$/, (reader, query) => reader.smaPostings(query)],
  [/^\/recruitment\/sources$/, (reader) => reader.recruitmentSources()],
  [/^\/recruitment\/comparison$/, (reader, query) => reader.recruitmentComparison(query)],
  [/^\/recruitment\/postings$/, (reader, query) => reader.recruitmentPostings(query)],
  [/^\/reminder-rules$/, (reader) => reader.reminderRules()],
  [/^\/materials$/, (reader) => reader.materials()],
  [/^\/growth\/facts$/, (reader, query) => reader.growthFacts(query)],
  [/^\/growth\/unlocks$/, (reader) => reader.growthUnlocks()],
  [/^\/reminder-audit$/, (reader) => reader.reminderAudit()],
  [/^\/top-todos$/, (reader) => reader.topTodos()],
  [/^\/daily$/, (reader) => reader.daily()],
  [/^\/daily\/week-notes$/, (reader) => reader.weekNotes()]
];

/** 把渲染进程传来的只读路径映射到读取层；返回 {ok,data} 或 {ok:false,error}，不抛错。 */
export function createDashboardApi(reader) {
  return (rawPath) => {
    if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.startsWith('//')) return { ok: false, error: '路径无效' };
    let url;
    try { url = new URL(rawPath, 'http://dashboard.local'); } catch { return { ok: false, error: '路径无效' }; }
    for (const [pattern, handler] of ROUTES) {
      const match = pattern.exec(url.pathname);
      if (!match) continue;
      try { return { ok: true, data: handler(reader, Object.fromEntries(url.searchParams), match) }; }
      catch (error) { return { ok: false, error: error.message || '读取失败' }; }
    }
    return { ok: false, error: '不支持的读取路径' };
  };
}
