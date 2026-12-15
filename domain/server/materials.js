import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { GrowthError, validPast } from './growthStore.js';
import { createCompanyMatcher, createNameParser, normalizeCompanyKey, parseMaterialName } from '../../shared/material-naming.js';

const MAX_BYTES = 2 * 1024 * 1024;
const KINDS = ['interview', 'review', 'other'];
const OPENERS = ['system', 'obsidian'];
const digest = (buf) => createHash('sha256').update(buf).digest('hex');
const filenameKey = (text) => text.normalize('NFC').toLowerCase();
const folded = (p) => process.platform === 'win32' ? p.toLowerCase() : p;
const inside = (root, file) => {
  const rel = path.relative(folded(root), folded(file));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
};

export function createMaterialService({ db, growth, clock = () => new Date().toISOString(), changed = () => {}, openFile }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS material_roots (
      id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL, kind TEXT NOT NULL,
      recursive INTEGER NOT NULL DEFAULT 1, opener TEXT NOT NULL DEFAULT 'system', active INTEGER NOT NULL DEFAULT 1,
      scanned_at TEXT, error TEXT
    );
    CREATE TABLE IF NOT EXISTS materials (
      id TEXT PRIMARY KEY, root_id TEXT NOT NULL, rel_path TEXT NOT NULL, title TEXT NOT NULL,
      kind TEXT NOT NULL, file_key TEXT NOT NULL, hash TEXT NOT NULL,
      bytes INTEGER NOT NULL, missing INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
      -- 资料组已下线；保留列只为兼容旧版插件备份的字段校验，代码不再读写。
      group_id TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_material_root ON materials(root_id,rel_path);
    CREATE TABLE IF NOT EXISTS material_actions (
      id TEXT PRIMARY KEY, material_id TEXT NOT NULL, type TEXT NOT NULL, at TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'client'
    );
    CREATE INDEX IF NOT EXISTS idx_material_action_history ON material_actions(material_id,at DESC,id DESC);
    CREATE TABLE IF NOT EXISTS material_company_links (
      material_id TEXT PRIMARY KEY REFERENCES materials(id), company_id TEXT NOT NULL, company_name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS material_company_rules (
      id TEXT PRIMARY KEY, prefix TEXT NOT NULL, match_prefix TEXT NOT NULL,
      company_id TEXT NOT NULL, company_name TEXT NOT NULL, UNIQUE(match_prefix,company_id)
    );
    CREATE TABLE IF NOT EXISTS material_company_aliases (
      id TEXT PRIMARY KEY, alias TEXT NOT NULL, alias_key TEXT NOT NULL UNIQUE,
      company_id TEXT NOT NULL, company_name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS material_company_skips (
      material_id TEXT PRIMARY KEY, at TEXT NOT NULL
    );
  `);
  // 旧库升级：公司关联补上来源与命中的文件名片段，便于展示「按文件名自动关联」。
  const linkColumns = db.prepare('PRAGMA table_info(material_company_links)').all().map((column) => column.name);
  if (!linkColumns.includes('source')) db.exec("ALTER TABLE material_company_links ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'");
  if (!linkColumns.includes('matched_text')) db.exec("ALTER TABLE material_company_links ADD COLUMN matched_text TEXT NOT NULL DEFAULT ''");
  // 目录级文件名正则；解析出的四段直接落库，快照与匹配都不用每次重算。
  const rootColumns = db.prepare('PRAGMA table_info(material_roots)').all().map((column) => column.name);
  if (!rootColumns.includes('name_pattern')) db.exec("ALTER TABLE material_roots ADD COLUMN name_pattern TEXT NOT NULL DEFAULT ''");
  const materialColumns = db.prepare('PRAGMA table_info(materials)').all().map((column) => column.name);
  for (const column of ['parsed_company', 'parsed_role', 'parsed_round', 'parsed_purpose']) {
    if (!materialColumns.includes(column)) db.exec(`ALTER TABLE materials ADD COLUMN ${column} TEXT`);
  }
  // 资料组已下线：旧库里的分组值统一清空，每篇资料各自独立；列保留只为兼容旧备份的字段校验。
  if (materialColumns.includes('group_id')) db.exec("UPDATE materials SET group_id='' WHERE group_id<>''");
  const roots = () => db.prepare('SELECT * FROM material_roots WHERE active=1 ORDER BY name,id').all();
  function rootById(id) {
    const r = db.prepare('SELECT * FROM material_roots WHERE id=? AND active=1').get(id);
    if (!r) throw new GrowthError('关联目录不存在', 404);
    return r;
  }
  function rootPath(value) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw new GrowthError('请填写目录的完整路径');
    let p;
    try { p = realpathSync(value); } catch { throw new GrowthError('目录不存在或不可访问'); }
    if (!statSync(p).isDirectory()) throw new GrowthError('只能关联目录，不能关联单个文件');
    return p;
  }
  function saveRoot(input, id, companies = [], hostAliases = []) {
    const old = id ? rootById(id) : null;
    const p = rootPath(input.path ?? old?.path);
    const kind = input.kind ?? old?.kind ?? 'interview';
    const opener = input.opener ?? old?.opener ?? 'system';
    const recursive = input.recursive ?? !!old?.recursive;
    if (!KINDS.includes(kind) || !OPENERS.includes(opener)) throw new GrowthError('资料类型或打开方式不支持');
    if (input.recursive !== undefined && typeof input.recursive !== 'boolean') throw new GrowthError('递归开关必须为布尔值');
    for (const r of roots()) {
      if (r.id !== id && (inside(r.path, p) || inside(p, r.path))) throw new GrowthError('该目录已关联或与现有目录重叠', 409);
    }
    const name = String(input.name ?? old?.name ?? '').trim() || path.basename(p);
    if (!name || name.length > 120) throw new GrowthError('目录名称应为 1—120 字');
    // 文件名正则按目录保存；留空就用默认的「公司-岗位-轮次-用途」。写错在保存前就拦下。
    const rawPattern = input.pattern ?? input.name_pattern ?? old?.name_pattern ?? '';
    if (typeof rawPattern !== 'string' || rawPattern.length > 500) throw new GrowthError('文件名正则应少于 500 字');
    const namePattern = rawPattern.trim();
    try { createNameParser(namePattern); }
    catch (error) { throw new GrowthError(error.message); }
    id ||= randomUUID();
    const inactive = db.prepare('SELECT id FROM material_roots WHERE path=? AND active=0').get(p);
    if (!old && inactive) id = inactive.id;
    db.prepare(`INSERT INTO material_roots(id,path,name,kind,recursive,opener,active,name_pattern) VALUES(?,?,?,?,?,?,1,?)
      ON CONFLICT(id) DO UPDATE SET path=excluded.path,name=excluded.name,kind=excluded.kind,
      recursive=excluded.recursive,opener=excluded.opener,active=1,name_pattern=excluded.name_pattern`).run(id, p, name, kind,
      input.recursive === undefined && !old ? 1 : Number(recursive), opener, namePattern);
    // 显式调整目录类别时同步资料分类；分组与学习记录保持不变。
    if (old && old.kind !== kind) db.prepare('UPDATE materials SET kind=? WHERE root_id=?').run(kind, id);
    scan(id, companies, hostAliases);
    return rootById(id);
  }
  /** 一次性清掉旧版资料组留下的分组值，返回是否有改动。 */
  function clearLegacyGroups() {
    return db.prepare("UPDATE materials SET group_id='' WHERE group_id<>''").run().changes;
  }
  function list() {
    return db.prepare(`SELECT m.id,m.root_id,m.rel_path,m.title,m.kind,m.file_key,m.hash,m.bytes,m.missing,m.updated_at,
      m.parsed_company,m.parsed_role,m.parsed_round,m.parsed_purpose,
      r.name AS root_name,r.opener,r.name_pattern AS root_pattern,
      (SELECT COUNT(*) FROM material_actions a WHERE a.material_id=m.id AND a.type='study') AS sessions,
      (SELECT COUNT(*) FROM material_actions a WHERE a.material_id=m.id AND a.type='review') AS reviews
      FROM materials m JOIN material_roots r ON r.id=m.root_id WHERE r.active=1 ORDER BY m.missing,m.title,m.id`).all();
  }
  /**
   * 公司索引。别名优先取宿主公司档案的别名表（hostAliases：{alias, companyId, companyName}），
   * 插件自己的 material_company_aliases 只作为没有档案时的本地备用，同一写法以档案为准。
   */
  function companyIndex(companies, hostAliases = []) {
    const available = new Map(companies.map((company) => [company.id, company]));
    const resolve = (id, name) => ({ id, name: available.get(id)?.name || name, available: available.has(id) });
    const links = new Map(db.prepare('SELECT * FROM material_company_links').all()
      .map((row) => [row.material_id, { ...resolve(row.company_id, row.company_name), source: row.source || 'manual', matchedText: row.matched_text || '' }]));
    const rules = db.prepare('SELECT * FROM material_company_rules ORDER BY prefix,id').all()
      .map((row) => ({ id: row.id, prefix: row.prefix, matchPrefix: row.match_prefix, company: resolve(row.company_id, row.company_name) }));
    const aliasByKey = new Map();
    for (const row of Array.isArray(hostAliases) ? hostAliases : []) {
      const aliasKey = normalizeCompanyKey(row.alias);
      if (!aliasKey || !row.companyId) continue;
      aliasByKey.set(aliasKey, {
        id: `host:${aliasKey}`, alias: String(row.alias), aliasKey, host: true,
        company: resolve(String(row.companyId), row.companyName || '')
      });
    }
    for (const row of db.prepare('SELECT * FROM material_company_aliases ORDER BY alias,id').all()) {
      if (aliasByKey.has(row.alias_key)) continue;
      aliasByKey.set(row.alias_key, { id: row.id, alias: row.alias, aliasKey: row.alias_key, host: false, company: resolve(row.company_id, row.company_name) });
    }
    const aliases = [...aliasByKey.values()];
    const skipped = new Set(db.prepare('SELECT material_id FROM material_company_skips').all().map((row) => row.material_id));
    const matcher = createCompanyMatcher(companies, aliases.map(({ alias, aliasKey, company }) => ({ alias, aliasKey, companyId: company.id })));
    return {
      rules: rules.map(({ matchPrefix, ...rule }) => rule),
      aliases: aliases.map(({ aliasKey, ...alias }) => alias),
      forMaterial(material) {
        const linkRow = links.get(material.id) || null;
        const company = linkRow ? { id: linkRow.id, name: linkRow.name, available: linkRow.available } : null;
        const filename = filenameKey(path.basename(material.rel_path, path.extname(material.rel_path)));
        const suggestions = new Map();
        if (!company && !material.missing) {
          for (const rule of rules) {
            if (rule.company.available && filename.startsWith(rule.matchPrefix)) suggestions.set(rule.company.id, rule.company);
          }
        }
        const naming = material.missing ? null : (material.parsed_company
          ? { company: material.parsed_company, role: material.parsed_role, round: material.parsed_round, purpose: material.parsed_purpose }
          // 老数据没解析列时按默认约定补一次；目录自己配了正则就只认库里那一次结果。
          : material.root_pattern ? null : parseMaterialName(path.basename(material.rel_path)));
        let companyNameHint = null;
        let candidates = [];
        if (!company && naming) {
          companyNameHint = naming.company;
          const match = matcher(naming.company);
          candidates = match.candidates;
          if (match.company) {
            suggestions.set(match.company.id, { ...match.company, confidence: match.confidence, matchedText: match.matchedText });
          }
        }
        return {
          company, companySuggestions: [...suggestions.values()], naming,
          companySource: linkRow?.source || null, companyMatchedText: linkRow?.matchedText || '',
          companyNameHint, companyCandidates: candidates, ignored: skipped.has(material.id),
        };
      },
    };
  }
  function setCompany(id, company) {
    const row = material(id);
    rootById(row.root_id);
    if (company === null) {
      db.prepare('DELETE FROM material_company_links WHERE material_id=?').run(id);
      // 手动解除后记住，避免下次扫描又把这条资料链回去。
      db.prepare('INSERT OR REPLACE INTO material_company_skips(material_id,at) VALUES(?,?)').run(id, clock());
    } else link(id, company, 'manual', '');
    changed();
    return { ok: true };
  }
  // 沿用档案里同一家公司的人工作为别名，供后续文件名直接命中。
  function saveCompanyAlias({ id, alias }, company) {
    if (typeof alias !== 'string' || !alias.trim() || alias.trim().length > 60) {
      throw new GrowthError('请填写 1—60 字的公司别名，例如「蚂蚁集团」或「GalaSports」');
    }
    alias = alias.trim();
    const aliasKey = normalizeCompanyKey(alias);
    if (!aliasKey) throw new GrowthError('别名里没有可用字符，请换个写法');
    const duplicate = db.prepare('SELECT * FROM material_company_aliases WHERE alias_key=?').get(aliasKey);
    if (duplicate && duplicate.id !== id && duplicate.company_id !== company.id) {
      throw new GrowthError(`「${alias}」已经关联到「${duplicate.company_name}」，不能重复指向两家公司`, 409);
    }
    if (duplicate && duplicate.id !== id && duplicate.company_id === company.id) {
      db.prepare('DELETE FROM material_company_aliases WHERE id=?').run(duplicate.id);
    }
    if (id && !db.prepare('SELECT 1 FROM material_company_aliases WHERE id=?').get(id)) throw new GrowthError('这个别名已被删除', 404);
    id ||= randomUUID();
    db.prepare(`INSERT INTO material_company_aliases(id,alias,alias_key,company_id,company_name) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET alias=excluded.alias,alias_key=excluded.alias_key,
      company_id=excluded.company_id,company_name=excluded.company_name`)
      .run(id, alias, aliasKey, company.id, company.name);
    changed();
    return { id, alias, aliasKey, company };
  }
  function removeCompanyAlias(id) {
    const result = { ok: !!db.prepare('DELETE FROM material_company_aliases WHERE id=?').run(id).changes };
    changed();
    return result;
  }
  // 全量按文件名补关联：只补没有关联、且用户没有手动解除过的资料。
  function autoLinkAll(companies, hostAliases = []) {
    const matcher = createMatcher(companies, hostAliases);
    const skipped = new Set(db.prepare('SELECT material_id FROM material_company_skips').all().map((row) => row.material_id));
    const rows = db.prepare(`SELECT m.id,m.rel_path,m.title,m.missing,m.parsed_company,
      (SELECT COUNT(*) FROM material_company_links l WHERE l.material_id=m.id) AS linked
      FROM materials m JOIN material_roots r ON r.id=m.root_id WHERE r.active=1 ORDER BY m.missing,m.title,m.id`).all();
    let linked = 0;
    const unmatched = [];
    for (const row of rows) {
      if (row.linked || row.missing || skipped.has(row.id) || !row.parsed_company) continue;
      const match = matcher(row.parsed_company);
      if (!match.company) {
        unmatched.push({ id: row.id, title: row.title, companyName: row.parsed_company });
        continue;
      }
      link(row.id, match.company, match.confidence === 'partial' ? 'auto-partial' : 'auto', row.parsed_company);
      linked += 1;
    }
    changed();
    return { linked, total: rows.length, unmatched };
  }
  function ignoreCompanyLink(id) {
    const row = material(id);
    rootById(row.root_id);
    db.prepare("DELETE FROM material_company_links WHERE material_id=? AND source LIKE 'auto%'").run(id);
    db.prepare('INSERT OR REPLACE INTO material_company_skips(material_id,at) VALUES(?,?)').run(id, clock());
    changed();
    return { ok: true };
  }
  // 把文件名里的一段公司写法整体认到某家公司：可同时写别名并批量关联已解析的文件。
  function linkParsedCompany(text, company, { createAlias = true } = {}) {
    if (typeof text !== 'string' || !text.trim()) throw new GrowthError('请指定文件名里的公司写法');
    const key = normalizeCompanyKey(text);
    if (!key) throw new GrowthError('文件名里的公司写法没有可用字符');
    let alias = null;
    if (createAlias) alias = saveCompanyAlias({ alias: text.trim() }, company);
    const rows = db.prepare(`SELECT m.id,m.rel_path,m.missing,m.parsed_company,
      (SELECT COUNT(*) FROM material_company_links l WHERE l.material_id=m.id) AS linked
      FROM materials m JOIN material_roots r ON r.id=m.root_id
      WHERE r.active=1 AND m.missing=0 ORDER BY m.title,m.id`).all();
    let linked = 0;
    for (const row of rows) {
      if (row.linked || !row.parsed_company) continue;
      if (normalizeCompanyKey(row.parsed_company) !== key) continue;
      link(row.id, company, 'manual', row.parsed_company);
      linked += 1;
    }
    changed();
    return { linked, alias, company: { id: company.id, name: company.name } };
  }
  function saveCompanyRule({ id, prefix }, company) {
    if (typeof prefix !== 'string' || !prefix.trim() || prefix.trim().length > 200 || /[\\/]/.test(prefix)) {
      throw new GrowthError('请填写 1—200 字的文件名前缀，例如「腾讯-」，只填写文件名的开头');
    }
    prefix = prefix.trim();
    const matchPrefix = filenameKey(prefix);
    const duplicate = db.prepare('SELECT id FROM material_company_rules WHERE match_prefix=? AND company_id=?').get(matchPrefix, company.id);
    if (duplicate && duplicate.id !== id) throw new GrowthError('这个文件名前缀已存在相同的公司规则', 409);
    if (id && !db.prepare('SELECT 1 FROM material_company_rules WHERE id=?').get(id)) throw new GrowthError('这条规则已被删除', 404);
    id ||= randomUUID();
    db.prepare(`INSERT INTO material_company_rules(id,prefix,match_prefix,company_id,company_name) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET prefix=excluded.prefix,match_prefix=excluded.match_prefix,company_id=excluded.company_id,company_name=excluded.company_name`)
      .run(id, prefix, matchPrefix, company.id, company.name);
    return { id, prefix, company };
  }
  function removeCompanyRule(id) {
    return { ok: !!db.prepare('DELETE FROM material_company_rules WHERE id=?').run(id).changes };
  }
  function scan(id, companies = [], hostAliases = []) {
    const root = rootById(id);
    const files = [], warnings = [];
    function walk(dir) {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        if (item.name.startsWith('.') || item.isSymbolicLink()) continue;
        const full = path.join(dir, item.name);
        if (item.isDirectory()) { if (root.recursive) walk(full); continue; }
        if (!item.isFile() || !['.md', '.txt'].includes(path.extname(full).toLowerCase())) continue;
        const stat = lstatSync(full);
        if (stat.size > MAX_BYTES) { warnings.push(`${item.name} 超过 2MB，已跳过`); continue; }
        if (!inside(root.path, realpathSync(full))) continue;
        const bytes = readFileSync(full);
        files.push({ rel: path.relative(root.path, full), hash: digest(bytes), bytes: bytes.length,
          fileKey: `${stat.dev}:${stat.ino}`, title: path.basename(full, path.extname(full)) });
      }
    }
    // 扫描中任一目录失败时保留完整旧索引，不把不可访问误判为全部删除。
    try { walk(root.path); } catch (e) {
      db.prepare('UPDATE material_roots SET error=? WHERE id=?').run(`扫描失败：${e.code || e.message}`, id);
      throw new GrowthError('扫描失败，请检查目录访问权限；原学习记录已保留');
    }
    if (files.length > 10000) throw new GrowthError('目录包含超过 10000 篇资料，请选择更小的子目录');
    const parseName = createNameParser(root.name_pattern);
    const old = db.prepare(`SELECT m.*,r.path AS root_path FROM materials m JOIN material_roots r ON r.id=m.root_id`).all();
    const used = new Set();
    const rels = new Set(files.map((f) => folded(f.rel)));
    const unavailable = (m) => m.root_id === id ? !rels.has(folded(m.rel_path)) : !existsSync(path.join(m.root_path, m.rel_path));
    db.exec('SAVEPOINT material_scan');
    try {
      for (const f of files) {
        let match = old.find((m) => !used.has(m.id) && m.root_id === id && folded(m.rel_path) === folded(f.rel));
        const candidates = old.filter((m) => !used.has(m.id) && unavailable(m));
        if (!match) {
          const identity = candidates.filter((m) => m.file_key === f.fileKey && !f.fileKey.endsWith(':0'));
          if (identity.length === 1) match = identity[0];
        }
        if (!match) {
          const sameContent = candidates.filter((m) => m.hash === f.hash);
          if (sameContent.length === 1 && files.filter((x) => x.hash === f.hash).length === 1) match = sameContent[0];
        }
        const materialId = match?.id || randomUUID();
        used.add(materialId);
        const naming = parseName(f.rel);
        db.prepare(`INSERT INTO materials(id,root_id,rel_path,title,kind,file_key,hash,bytes,missing,updated_at,
          parsed_company,parsed_role,parsed_round,parsed_purpose)
          VALUES(?,?,?,?,?,?,?,?,0,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET root_id=excluded.root_id,
          rel_path=excluded.rel_path,title=excluded.title,file_key=excluded.file_key,hash=excluded.hash,
          bytes=excluded.bytes,missing=0,updated_at=excluded.updated_at,
          parsed_company=excluded.parsed_company,parsed_role=excluded.parsed_role,
          parsed_round=excluded.parsed_round,parsed_purpose=excluded.parsed_purpose`).run(materialId, id, f.rel, f.title,
          match?.kind || root.kind, f.fileKey, f.hash, f.bytes, clock(),
          naming?.company ?? null, naming?.role ?? null, naming?.round ?? null, naming?.purpose ?? null);
      }
      for (const m of old.filter((m) => m.root_id === id && !used.has(m.id))) {
        db.prepare('UPDATE materials SET missing=1 WHERE id=?').run(m.id);
      }
      db.prepare('UPDATE material_roots SET scanned_at=?,error=NULL WHERE id=?').run(clock(), id);
      db.exec('RELEASE material_scan');
    } catch (e) { db.exec('ROLLBACK TO material_scan'); db.exec('RELEASE material_scan'); throw e; }
    const linked = linkScanned(id, companies, hostAliases);
    changed();
    return { found: files.length, warnings, linked };
  }
  // 扫描后按「公司-岗位-轮次-用途」自动关联；用户手动解除过的资料不重复关联。
  function linkScanned(rootId, companies, hostAliases = []) {
    if (!companies.length) return 0;
    const matcher = createMatcher(companies, hostAliases);
    const skipped = new Set(db.prepare('SELECT material_id FROM material_company_skips').all().map((row) => row.material_id));
    const rows = db.prepare(`SELECT m.id,m.rel_path,m.missing,m.parsed_company,
      (SELECT COUNT(*) FROM material_company_links l WHERE l.material_id=m.id) AS linked
      FROM materials m JOIN material_roots r ON r.id=m.root_id WHERE r.active=1 AND m.root_id=?`).all(rootId);
    let linked = 0;
    for (const row of rows) {
      if (row.linked || row.missing || skipped.has(row.id) || !row.parsed_company) continue;
      const match = matcher(row.parsed_company);
      if (!match.company) continue;
      link(row.id, match.company, match.confidence === 'partial' ? 'auto-partial' : 'auto', row.parsed_company);
      linked += 1;
    }
    return linked;
  }
  function localAliases() {
    return db.prepare('SELECT alias,alias_key,company_id FROM material_company_aliases').all()
      .map((row) => ({ alias: row.alias, aliasKey: row.alias_key, companyId: row.company_id }));
  }
  /** 自动关联用的匹配器：档案别名优先，本地别名补空缺，同一写法不重复。 */
  function createMatcher(companies, hostAliases = []) {
    const byKey = new Map();
    for (const row of Array.isArray(hostAliases) ? hostAliases : []) {
      const aliasKey = normalizeCompanyKey(row.alias);
      if (aliasKey && row.companyId) byKey.set(aliasKey, { alias: row.alias, aliasKey, companyId: row.companyId });
    }
    for (const row of localAliases()) if (!byKey.has(row.aliasKey)) byKey.set(row.aliasKey, row);
    return createCompanyMatcher(companies, [...byKey.values()]);
  }
  function link(id, company, source, matchedText = '') {
    db.prepare(`INSERT INTO material_company_links(material_id,company_id,company_name,source,matched_text) VALUES(?,?,?,?,?)
      ON CONFLICT(material_id) DO UPDATE SET company_id=excluded.company_id,company_name=excluded.company_name,
      source=excluded.source,matched_text=excluded.matched_text`).run(id, company.id, company.name, source, matchedText);
    db.prepare('DELETE FROM material_company_skips WHERE material_id=?').run(id);
  }
  function material(id) {
    const m = db.prepare(`SELECT id,root_id,rel_path,title,kind,file_key,hash,bytes,missing,updated_at,
      parsed_company,parsed_role,parsed_round,parsed_purpose FROM materials WHERE id=?`).get(id);
    if (!m) throw new GrowthError('资料不存在', 404);
    return m;
  }
  function fullPath(id) {
    const m = material(id), root = rootById(m.root_id);
    if (m.missing) throw new GrowthError('资料不在当前扫描范围或已缺失，请扫描更新', 404);
    let full;
    try { full = realpathSync(path.join(root.path, m.rel_path)); } catch { throw new GrowthError('资料已移动或缺失，请扫描更新', 404); }
    if (!inside(root.path, full) || !['.md', '.txt'].includes(path.extname(full).toLowerCase())) throw new GrowthError('资料已超出关联范围', 403);
    return { m, root, full };
  }
  function content(id) {
    const { m, full } = fullPath(id);
    if (statSync(full).size > MAX_BYTES) throw new GrowthError('资料超过 2MB');
    return { ...m, content: readFileSync(full, 'utf8') };
  }
  function history(id, { page, limit } = {}) {
    const m = material(id); rootById(m.root_id);
    const where = "FROM material_actions WHERE material_id=? AND type IN ('study','review')";
    const query = db.prepare(`SELECT id,type,at,note ${where} ORDER BY at DESC,id DESC LIMIT ? OFFSET ?`);
    if (page === undefined && limit === undefined) return query.all(id, 100, 0);
    limit ??= 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (page !== undefined && (!Number.isSafeInteger(page) || page < 0))) {
      throw new GrowthError('学习历史页码无效，每页可查询 1—100 条');
    }
    const { total } = db.prepare(`SELECT COUNT(*) AS total ${where}`).get(id);
    const count = Math.ceil(total / limit);
    page = Math.min(page ?? 0, Math.max(0, count - 1));
    return { rows: query.all(id, limit, page * limit), page, count, total };
  }
  function resource(id, relative) {
    const { full, root } = fullPath(id);
    if (typeof relative !== 'string' || !relative || relative.length > 4096 || path.isAbsolute(relative) || /^[a-z][a-z0-9+.-]*:/i.test(relative)) throw new GrowthError('图片路径无效');
    let candidate;
    try { candidate = realpathSync(path.resolve(path.dirname(full), relative)); } catch { throw new GrowthError('图片不存在', 404); }
    if (!inside(root.path, candidate)) throw new GrowthError('图片不在关联目录内', 403);
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[path.extname(candidate).toLowerCase()];
    if (!mime || !statSync(candidate).isFile() || statSync(candidate).size > 8 * 1024 * 1024) throw new GrowthError('图片类型不支持或超过 8MB');
    return { buffer: readFileSync(candidate), mime };
  }
  function refreshFacts({ silent = false } = {}) {
    const actions = db.prepare(`SELECT a.*,m.title FROM material_actions a JOIN materials m ON a.material_id=m.id
      WHERE a.type IN ('study','review') ORDER BY a.at,a.id`).all();
    const facts = [];
    for (const a of actions) {
      const historical = a.at.slice(0, 10) !== clock().slice(0, 10);
      const data = { title: a.title, materialId: a.material_id, note: a.note };
      if (a.type === 'study') {
        facts.push({ id: `study:first:${a.material_id}`, type: 'study.completed', subject: a.material_id, at: a.at, data, historical });
        facts.push({ id: `study:session:${a.id}`, type: 'study.session', subject: a.material_id, at: a.at, data, historical });
      } else facts.push({ id: `review:${a.material_id}`, type: 'review.completed', subject: a.material_id, at: a.at, data, historical });
      facts.push({ id: `activity:material:${a.id}`, type: 'activity', subject: a.material_id, at: a.at, data, historical });
    }
    growth.reconcile(facts, { silent });
  }
  function record(id, input) {
    const m = material(id);
    rootById(m.root_id);
    const type = input.type;
    if (!['browse', 'open', 'study', 'review'].includes(type)) throw new GrowthError('不支持的学习行为');
    if (type === 'review' && m.kind !== 'review') throw new GrowthError('请先将资料类别设为个人复盘');
    const at = validPast(input.at || clock(), clock());
    const requestId = input.request_id;
    if (typeof requestId !== 'string' || !requestId || requestId.length > 120) throw new GrowthError('缺少有效的请求标识');
    if (typeof (input.note ?? '') !== 'string' || (input.note || '').length > 2000) throw new GrowthError('记录说明不超过 2000 字');
    const existing = db.prepare('SELECT material_id,type FROM material_actions WHERE id=?').get(requestId);
    if (existing && (existing.material_id !== id || existing.type !== type)) throw new GrowthError('请求标识已用于其他记录', 409);
    const r = db.prepare('INSERT OR IGNORE INTO material_actions(id,material_id,type,at,note) VALUES(?,?,?,?,?)')
      .run(requestId, id, type, at, input.note || '');
    refreshFacts({ silent: !r.changes });
    changed();
    return { ok: true, duplicate: !r.changes };
  }
  function update(id, patch) {
    const m = material(id);
    rootById(m.root_id);
    if (patch.kind !== undefined && !KINDS.includes(patch.kind)) throw new GrowthError('资料类别不支持');
    if (patch.kind !== undefined && patch.kind !== m.kind) {
      db.prepare('UPDATE materials SET kind=? WHERE id=?').run(patch.kind, id);
      refreshFacts({ silent: true });
      changed();
    }
    return material(id);
  }
  async function open(id) {
    const { root, full } = fullPath(id);
    if (root.opener === 'obsidian') return { uri: 'obsidian://open?path=' + encodeURIComponent(full) };
    if (openFile) await openFile(full);
    else await new Promise((resolve, reject) => {
      const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      const child = spawn(command, [full], { shell: false, windowsHide: true, stdio: 'ignore', detached: true });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    return { ok: true };
  }
  function removeRoot(id) {
    rootById(id);
    db.prepare('UPDATE material_roots SET active=0 WHERE id=?').run(id);
    changed();
  }
  return { roots, rootById, saveRoot, list, scan, content, history, resource, record, update, open, removeRoot, refreshFacts,
    clearLegacyGroups, companyIndex, setCompany, saveCompanyRule, removeCompanyRule,
    saveCompanyAlias, removeCompanyAlias, autoLinkAll, ignoreCompanyLink, linkParsedCompany };
}

export async function chooseDirectory() {
  if (process.platform !== 'win32') throw new GrowthError('请在路径框填写本地目录');
  return new Promise((resolve, reject) => {
    const script = "Add-Type -AssemblyName System.Windows.Forms; [Console]::OutputEncoding = [Text.Encoding]::UTF8; $dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = '选择面经或复盘目录'; if ($dialog.ShowDialog() -eq 'OK') { [Console]::Write($dialog.SelectedPath) }";
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { shell: false, windowsHide: true });
    const parts = [];
    child.stdout.on('data', (p) => parts.push(p));
    child.stderr.resume();
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(Buffer.concat(parts).toString('utf8').replace(/^\uFEFF/, '').trim()) : reject(new GrowthError('目录选择器未能启动，请直接填写路径')));
  });
}
