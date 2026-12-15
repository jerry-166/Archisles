import {
  normalizeName,
  setCompanyIdentityConfig,
  defaultCompanyIdentityGroups,
  defaultEmployerDomains,
} from './mailExtractor.js';

/**
 * 公司身份组与雇主域名的库内配置。
 * ---------------------------------------------------------------------------
 * 身份组原本写死在 mailExtractor.js 里，按评测集口径维护，新增主体必须改代码；
 * 这里把同一份数据搬进库表，代码只保留兜底默认值（见 mailExtractor.js）。
 *
 *   mail_company_identity_members  每个等价写法一行，指向所属主档
 *   mail_employer_domains          发件域名 → 公司，仅在正文/主题都识别不到公司时兜底
 *
 * 建表用 IF NOT EXISTS；只有表是本次新建时才灌入代码默认值，
 * 因此用户把表清空后不会被重新灌回去。加载失败时调用方应继续用代码默认值。
 */

export function ensureIdentityConfigTables(db) {
  const existed = !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='mail_company_identity_members'").get();
  db.exec(`CREATE TABLE IF NOT EXISTS mail_company_identity_members(
    name_key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    canonical TEXT NOT NULL,
    extract INTEGER NOT NULL DEFAULT 1);`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_mail_identity_canonical ON mail_company_identity_members(canonical);');
  db.exec(`CREATE TABLE IF NOT EXISTS mail_employer_domains(
    domain TEXT PRIMARY KEY,
    company TEXT NOT NULL);`);
  if (!existed) seedDefaultIdentityConfig(db);
  return { seeded: !existed };
}

function seedDefaultIdentityConfig(db) {
  const insertMember = db.prepare('INSERT OR IGNORE INTO mail_company_identity_members(name_key,name,canonical,extract) VALUES(?,?,?,?)');
  for (const group of defaultCompanyIdentityGroups()) {
    for (const name of [group.canonical, ...group.variants]) insertMember.run(normalizeName(name), name, group.canonical, group.extract ? 1 : 0);
  }
  const insertDomain = db.prepare('INSERT OR IGNORE INTO mail_employer_domains(domain,company) VALUES(?,?)');
  for (const [domain, company] of defaultEmployerDomains()) insertDomain.run(domain, company);
}

// 读出当前库内配置；表不存在时返回 null，由调用方决定是否回落到代码默认值。
export function loadIdentityConfig(db) {
  const hasMembers = !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='mail_company_identity_members'").get();
  if (!hasMembers) return null;
  const groups = new Map();
  for (const row of db.prepare('SELECT name,canonical,extract FROM mail_company_identity_members ORDER BY canonical,name_key').all()) {
    if (!groups.has(row.canonical)) groups.set(row.canonical, { canonical: row.canonical, variants: [], extract: row.extract !== 0 });
    const group = groups.get(row.canonical);
    if (normalizeName(row.name) !== normalizeName(row.canonical)) group.variants.push(row.name);
  }
  const hasDomains = !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='mail_employer_domains'").get();
  const domains = hasDomains ? db.prepare('SELECT domain,company FROM mail_employer_domains ORDER BY domain').all().map((row) => [row.domain, row.company]) : [];
  return { groups: [...groups.values()], domains };
}

// 建表（必要时灌默认值）并把库内配置推给抽取层。返回生效的配置。
export function applyIdentityConfig(db) {
  ensureIdentityConfigTables(db);
  const config = loadIdentityConfig(db);
  if (!config) return null;
  setCompanyIdentityConfig(config);
  return config;
}

// 覆盖写入一个身份组：同主档的旧写法先清掉，再写入新写法。
export function saveIdentityGroup(db, { canonical, variants = [], extract = true }) {
  const name = String(canonical || '').trim();
  if (!name) throw new Error('主档名不能为空');
  ensureIdentityConfigTables(db);
  db.prepare('DELETE FROM mail_company_identity_members WHERE canonical=?').run(name);
  const insert = db.prepare('INSERT OR IGNORE INTO mail_company_identity_members(name_key,name,canonical,extract) VALUES(?,?,?,?)');
  for (const member of [name, ...variants.map((value) => String(value || '').trim()).filter(Boolean)]) {
    insert.run(normalizeName(member), member, name, extract ? 1 : 0);
  }
  return applyIdentityConfig(db);
}

export function deleteIdentityGroup(db, canonical) {
  ensureIdentityConfigTables(db);
  db.prepare('DELETE FROM mail_company_identity_members WHERE canonical=?').run(String(canonical || '').trim());
  return applyIdentityConfig(db);
}

export function saveEmployerDomain(db, domain, company) {
  const host = String(domain || '').trim().toLowerCase();
  const name = String(company || '').trim();
  if (!host || !name) throw new Error('域名与公司都不能为空');
  ensureIdentityConfigTables(db);
  db.prepare('INSERT INTO mail_employer_domains(domain,company) VALUES(?,?) ON CONFLICT(domain) DO UPDATE SET company=excluded.company').run(host, name);
  return applyIdentityConfig(db);
}

export function deleteEmployerDomain(db, domain) {
  ensureIdentityConfigTables(db);
  db.prepare('DELETE FROM mail_employer_domains WHERE domain=?').run(String(domain || '').trim().toLowerCase());
  return applyIdentityConfig(db);
}
