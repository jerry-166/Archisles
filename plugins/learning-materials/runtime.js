import { randomUUID } from 'node:crypto';
import { createMaterialService } from '../../domain/server/materials.js';
import { GrowthError } from '../../domain/server/growthStore.js';
import { createSqliteState } from '../../shared/sqlite-state.js';

export async function createPlugin(ctx) {
  await ctx.initialize({ version: 1, database: null });
  if (ctx.read().version !== 1) throw new Error('学习资料数据版本不受支持，请使用兼容客户端');
  let facts = [];
  const clock = ctx.services.clock || (() => new Date().toISOString());
  const sql = await createSqliteState(ctx, (db) => createMaterialService({ db, clock,
    growth: { reconcile(batch) { const byId = new Map(); for (const fact of batch) if (!byId.has(fact.id)) byId.set(fact.id, fact); facts = [...byId.values()]; } },
    openFile: async (file) => { if (!ctx.services.openFile) throw new Error('此运行环境没有外部阅读器'); await ctx.services.openFile(file); },
  }));
  const materials = sql.service;
  // 资料组已下线：旧备份里的分组值在恢复后清空一次，之后各篇独立计数。
  if (materials.clearLegacyGroups()) await sql.write(() => materials.clearLegacyGroups());
  materials.refreshFacts({ silent: true });
  if (!Array.isArray(ctx.read().facts)) await ctx.mutate((state) => { state.facts = facts; });
  const write = (fn) => sql.write(fn, (state, effects) => { state.facts = facts; effects.emit('learning.changed', {}); }).catch((error) => { materials.refreshFacts({ silent: true }); throw error; });
  // 公司档案以主库的公司列表为准（careerCompanies 读的是「公司档案」全量，带档案自己的别名）；
  // 邮件插件提供的 career.companies 只是邮件里出现过的公司，拿它匹配会把大部分面经判成未匹配。
  let archivedCompanies = null;
  let archivedAt = 0;
  async function loadCompanies() {
    try {
      const rows = await ctx.services.careerCompanies?.();
      if (Array.isArray(rows) && rows.length) {
        const seen = new Set();
        archivedCompanies = rows
          .map(({ id, name, aliases }) => ({ id: String(id), name: String(name || ''), aliases: Array.isArray(aliases) ? aliases : [] }))
          .filter((row) => row.name && !seen.has(row.id) && seen.add(row.id));
        archivedAt = Date.now();
      }
    } catch (error) { ctx.log(`公司档案读取失败：${error.message}`); }
  }
  await loadCompanies();
  const companyOptions = () => archivedCompanies?.length
    ? archivedCompanies
    : ctx.collect('career.companies').map(({ id, name }) => ({ id: String(id), name, aliases: [] }));
  /** 档案里的别名表（一个写法只指向一家公司）；没有档案时为空，交给插件本地表兜底。 */
  const hostAliases = () => (archivedCompanies?.length
    ? archivedCompanies.flatMap((company) => (company.aliases || []).map((alias) => ({ alias, companyId: company.id, companyName: company.name })))
    : []);
  /** 打开面板、改关联之前先刷一遍档案，别让人看到几分钟前的公司列表。 */
  async function freshCompanies() {
    if (Date.now() - archivedAt > 1500) await loadCompanies();
    return companyOptions();
  }
  const canWriteHost = () => !!ctx.services.dashboardWrite && !!archivedCompanies?.length;
  async function hostWrite(operation, payload) {
    const result = await ctx.services.dashboardWrite({ operation, payload });
    if (!result?.ok) throw new GrowthError(result?.error || '公司档案写入失败', 409);
    await loadCompanies();
    return result.data;
  }
  function availableCompany(id) {
    const company = companyOptions().find((row) => row.id === String(id));
    if (!company) throw new GrowthError('这家公司当前不可选，请检查公司档案或重新选择', 409);
    return company;
  }
  const commands = {
    async 'material.link'(input) {
      if (typeof input.url !== 'string' || !/^https?:\/\//i.test(input.url)) throw new Error('只支持 HTTP 或 HTTPS 链接');
      if (!ctx.services.openExternal) throw new Error('此运行环境不能打开外部链接');
      await ctx.services.openExternal(new URL(input.url).href);
    },
    async 'root.add'(input) {
      const directory = input.path || await ctx.services.pickDirectory?.();
      if (!directory) return { cancelled: true };
      await freshCompanies();
      return write(() => materials.saveRoot({ ...input, path: directory }, undefined, companyOptions(), hostAliases()));
    },
    'root.update': async (input) => {
      if (input.rebind) {
        const directory = await ctx.services.pickDirectory?.();
        if (!directory) return { cancelled: true };
        input = { ...input, path: directory };
      }
      await freshCompanies();
      return write(() => materials.saveRoot(input, input.id, companyOptions(), hostAliases()));
    },
    'root.scan': async (input) => {
      await freshCompanies();
      return write(() => materials.scan(input.id, companyOptions(), hostAliases()));
    },
    'root.remove': (input) => write(() => materials.removeRoot(input.id)),
    'material.read': (input) => write(() => {
      const result = materials.content(input.id);
      materials.record(input.id, { type: 'browse', request_id: randomUUID() });
      return result;
    }),
    'material.resource'(input) {
      const result = materials.resource(input.id, input.relative);
      return { mime: result.mime, base64: result.buffer.toString('base64') };
    },
    'material.history': (input) => {
      if (!input.actionId) return sql.read(() => materials.history(input.id, input));
      return write(() => {
        const note = String(input.note || '').trim();
        const at = new Date(input.at);
        if (!Number.isFinite(at.getTime()) || at > new Date(clock()) || note.length > 2000) throw new Error('请核对时间和体会长度');
        const result = sql.db.prepare("UPDATE material_actions SET at=?,note=? WHERE id=? AND material_id=? AND type IN ('study','review') AND at=? AND COALESCE(note,'')=?")
          .run(at.toISOString(),note,input.actionId,input.id,input.originalAt,input.originalNote || '');
        if (!result.changes) throw new Error('记录已变化，请重新打开学习历史');
        materials.refreshFacts({ silent: true });
        return { saved: true };
      });
    },
    'material.update': (input) => write(() => materials.update(input.id, input)),
    'material.company': async ({ id, companyId }) => {
      await freshCompanies();
      return sql.write(() => materials.setCompany(id, companyId === null ? null : availableCompany(companyId)));
    },
    'material.company.ignore': ({ id }) => sql.write(() => materials.ignoreCompanyLink(id)),
    'material.company.auto': async () => {
      await freshCompanies();
      return sql.write(() => materials.autoLinkAll(companyOptions(), hostAliases()));
    },
    'material.company.bulk': async ({ text, companyId, createAlias }) => {
      await freshCompanies();
      return sql.write(() => materials.linkParsedCompany(text, availableCompany(companyId), { createAlias: createAlias !== false }));
    },
    'company.rule.save': (input) => sql.write(() => materials.saveCompanyRule(input, availableCompany(input.companyId))),
    'company.rule.remove': ({ id }) => sql.write(() => materials.removeCompanyRule(id)),
    // 别名归公司档案：有档案就写档案的别名表（邮件抽取也用它），没有才落在插件本地表。
    'company.alias.save': async (input) => {
      await freshCompanies();
      const company = availableCompany(input.companyId);
      if (canWriteHost()) {
        const saved = await hostWrite('company.alias.add', { id: company.id, alias: input.alias });
        return { alias: { id: `host:${saved.alias}`, alias: saved.alias, company: { id: company.id, name: company.name } }, host: true };
      }
      return sql.write(() => materials.saveCompanyAlias(input, company));
    },
    'company.alias.remove': async ({ id, alias }) => {
      const value = alias || (String(id || '').startsWith('host:') ? String(id).slice(5) : '');
      if (value && canWriteHost()) {
        const key = (text) => String(text || '').normalize('NFKC').toLowerCase();
        const owner = archivedCompanies.find((row) => (row.aliases || []).some((item) => key(item) === key(value)));
        if (!owner) throw new GrowthError('这条别名不在公司档案里，刷新后再试', 409);
        await hostWrite('company.alias.remove', { id: owner.id, alias: value });
        return { ok: true, host: true };
      }
      return sql.write(() => materials.removeCompanyAlias(id));
    },
    // 文件名里的公司在档案里没有时，直接建一份，不用切到公司档案页。
    'company.create': async ({ name, notes, single }) => {
      if (!ctx.services.dashboardWrite) throw new GrowthError('当前环境不能写公司档案，请到「公司档案」手动添加', 409);
      const created = await hostWrite('company.create', { name, notes });
      if (single) {
        await loadCompanies();
        return { company: { id: String(created.id), name: created.name }, source: 'archive' };
      }
      // 刚补的公司往往就是为了对上刚放进目录的面经：顺手把已关联目录重扫一遍再自动关联。
      for (const root of materials.roots().filter((row) => row.active)) {
        try { await write(() => materials.scan(root.id, companyOptions(), hostAliases())); }
        catch (error) { ctx.log(`重扫目录失败：${error.message}`); }
      }
      await write(() => materials.autoLinkAll(companyOptions(), hostAliases()));
      return { company: { id: String(created.id), name: created.name }, source: 'archive' };
    },
    'company.refresh': async () => {
      await loadCompanies();
      return { count: companyOptions().length, source: archivedCompanies?.length ? 'archive' : companyOptions().length ? 'mail' : 'none' };
    },
    'material.record': (input) => write(() => materials.record(input.id, { ...input, request_id: input.request_id || randomUUID() })),
    async 'material.open'(input) {
      const result = await materials.open(input.id);
      if (result.uri) {
        if (!ctx.services.openExternal) throw new Error('此运行环境不能打开 Obsidian');
        await ctx.services.openExternal(result.uri);
      }
      await write(() => materials.record(input.id, { type: 'open', request_id: randomUUID() }));
      return { ok: true };
    },
  };
  ctx.every(60000, async () => {
    await loadCompanies();
    if (!ctx.config().autoScan) return;
    for (const root of materials.roots()) { try { await commands['root.scan']({ id: root.id }); } catch (error) { ctx.log(error.message); } }
  });
  return {
    commands,
    providers: { 'growth.facts': () => ctx.read().facts || [], 'growth.sources': () => {
      const tables = ctx.read().database?.tables;
      const active = new Set((tables?.material_roots || []).filter((r) => r.active).map((r) => r.id));
      return (tables?.materials || []).filter((m) => active.has(m.root_id)).map((m) => ({ kind: 'material', id: m.id, title: m.title, pluginId: 'learning-materials', pageId: 'materials', missing: !!m.missing }));
    } },
    // 扫描时刻仍在备份中。页面只消费用于展示与交互的索引内容。
    snapshot: () => sql.read(() => {
      const companies = companyOptions();
      const index = materials.companyIndex(companies, hostAliases());
      return {
        roots: materials.roots().map((root) => ({ ...root })),
        materials: materials.list().map((row) => {
          const extras = index.forMaterial(row);
          const { updated_at, parsed_company, parsed_role, parsed_round, parsed_purpose, root_pattern, ...material } = row;
          return { ...material, ...extras };
        }),
        companies,
        companySource: archivedCompanies?.length ? 'archive' : companies.length ? 'mail' : 'none',
        companyRules: index.rules,
        companyAliases: index.aliases,
        config: ctx.config(),
      };
    }),
    dispose: () => sql.close(),
  };
}
