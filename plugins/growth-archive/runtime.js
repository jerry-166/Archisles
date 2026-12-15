import { createGrowthStore } from '../../domain/server/growthStore.js';
import { createSqliteState } from '../../shared/sqlite-state.js';

export async function createPlugin(ctx) {
  await ctx.initialize({ version: 1, database: null });
  if (ctx.read().version !== 1) throw new Error('成长档案数据版本不受支持，请使用兼容客户端');
  const proposals = [];
  const sql = await createSqliteState(ctx, (db) => createGrowthStore({ db, clock: ctx.services.clock, notify: (achievement) => proposals.push(achievement) }));
  const growth = sql.service;
  const output = (_state, effects) => {
    for (const achievement of proposals.splice(0)) {
      effects.notify(achievement.title, achievement.reason, { pageId: 'growth', recordId: achievement.key });
      effects.emit('growth.unlocked', achievement);
    }
    effects.emit('growth.changed', {});
  };
  async function reconcile(silent = false) {
    const companies = await ctx.services.careerCompanies?.() || ctx.collect('career.companies') || [];
    const historical = await ctx.services.growthFacts?.() || [];
    const live = ctx.collect('growth.facts') || [];
    return sql.write(() => {
      const personal = growth.facts().filter((fact) => fact.type === 'personal.moment');
      // 主库的历史事实是完整底稿，插件的新事实只覆盖同 ID 的记录。
      const byId = new Map();
      for (const fact of historical) byId.set(String(fact.id), { ...fact, data: { ...(fact.data || {}) } });
      for (const fact of live) {
        const previous = byId.get(String(fact.id));
        byId.set(String(fact.id), { ...previous, ...fact, data: { ...(previous?.data || {}), ...(fact.data || {}) } });
      }
      const incoming = [...byId.values()];
      // 历史面试事实大多没有轮次；同一家公司同一天只把第一场认作一面，
      // 这样「第一次一面」才会落在真正最早的那场面试，而不是最近同步的一封邮件。
      const seenInterviewDays = new Set();
      for (const fact of incoming.filter((item) => item.type === 'interview.completed').sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
        const key = `${fact.data?.title || ''}|${String(fact.at || '').slice(0, 10)}`;
        if (seenInterviewDays.has(key)) continue;
        seenInterviewDays.add(key);
        if (!fact.data?.stage && !fact.data?.inferredStage) fact.data = { ...(fact.data || {}), inferredStage: 'first' };
      }
      const offeredCompanies = new Map(companies
        .filter((company) => String(company.status || '').toLowerCase() === 'offered'
          || String(company.latest_stage || '').toLowerCase() === 'offered')
        .map((company) => [company.name, company]));
      // 公司档案已到 offer，只把这家公司最后一场面试补成 HR；不能把所有面试都当成 HR。
      for (const [name, company] of offeredCompanies) {
        const latest = incoming
          .filter((fact) => fact.type === 'interview.completed' && fact.data?.title === name)
          .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
        if (latest && !latest.data?.stage && !latest.data?.inferredStage) {
          latest.data = { ...(latest.data || {}), inferredStage: 'hr' };
        }
      }
      // 如果这家公司连面试事实都没同步进来，用公司档案里的最近一场面试补一条 HR 事实，
      // 保证「上层状态覆盖下层状态」在成就里也成立。
      const seen = new Set(incoming.map((fact) => String(fact.id)));
      for (const [name, company] of offeredCompanies) {
        const event = company.latest_interview;
        if (!event) continue;
        const id = `interview.completed:${event.id}:inferred`;
        if (seen.has(id)) continue;
        seen.add(id);
        incoming.push({
          id, type: 'interview.completed', subject: String(event.id),
          at: event.start_time || event.end_time || event.created_at,
          data: { title: name, eventId: event.id, messageId: event.message_id || '', stage: 'hr', inferredStage: 'hr' },
          historical: true,
        });
      }
      // 当前进度使用公开的最新事实，永久授予与来源快照保存在独立表中。
      sql.db.prepare("DELETE FROM growth_facts WHERE type!='personal.moment'").run();
      return growth.reconcile([...incoming, ...personal], { silent });
    }, output).catch((error) => { proposals.length = 0; throw error; });
  }
  for (const topic of ['action-workbench.changed', 'learning.changed', 'mail.changed']) ctx.on(topic, () => reconcile(false));
  return {
    commands: {
      'growth.reconcile': () => reconcile(true),
      'growth.settings': (input) => sql.write(() => growth.setSettings(input), output),
      'growth.moment': (input) => sql.write(() => growth.personal(input), output),
      'growth.note': (input) => sql.write(() => growth.note(input.key, input.note), output),
    },
    ready: () => reconcile(true),
    snapshot: () => sql.read(() => ({ ...growth.state(), facts: growth.facts(), sources: ctx.collect('growth.sources') })),
    dispose: () => sql.close(),
  };
}
