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
      // 推测和历史合成的面试不能授予永久成就。保留已经授予的历史记录。
      for (const fact of incoming) {
        if (fact.type !== 'interview.completed') continue;
        if (String(fact.id).endsWith(':inferred')) fact.data.stage = '';
        delete fact.data.inferredStage;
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
      'growth.moment.edit': ({ id, title, note, at, remove, restore, revoke }) => sql.write(() => {
        const recycle = ctx.read().recycle || [];
        if (restore) {
          const entry = recycle.find(row => row.id === id);
          if (!entry) throw new Error('该记录已恢复或已不存在');
          if (entry.unlock) return { restored: id };
          if (growth.facts().some(row => row.id === id)) throw new Error('同名记录仍在使用');
          growth.personal({ ...entry.data, occurred_at: entry.at, request_id: entry.subject });
          return { restored: id };
        }
        if (revoke) {
          const unlock = growth.state().history.find(row => row.key === id);
          if (!unlock || recycle.some(row => row.id === id)) throw new Error('成就已撤销或不存在');
          return { deleted: { id, unlock: true, data: { title: unlock.title } } };
        }
        const fact = growth.facts().find(item => item.type === 'personal.moment' && item.id === id);
        if (!fact) throw new Error('成长时刻已不存在');
        sql.db.prepare("DELETE FROM growth_facts WHERE id=? AND type='personal.moment'").run(id);
        if (!remove) return growth.personal({ title, note, occurred_at: at || fact.at, request_id: fact.subject });
        growth.reconcile([], { silent: true });
        return { deleted: fact };
      }, (state, effects, result) => {
        if (result?.deleted) state.recycle = [...(state.recycle || []), result.deleted];
        if (result?.restored) state.recycle = (state.recycle || []).filter(row => row.id !== result.restored);
        output(state, effects);
      }),
      'growth.note': (input) => sql.write(() => growth.note(input.key, input.note), output),
    },
    ready: () => reconcile(true),
    snapshot: () => sql.read(() => {
      const recycle = ctx.read().recycle || [];
      const result = growth.state();
      result.history = result.history.filter(entry => !recycle.some(row => row.unlock && row.id === entry.key));
      for (const rule of result.catalog) rule.unlocked = result.history.some(entry => entry.rule_id === rule.id);
      return { ...result, recycle, facts: growth.facts(), sources: ctx.collect('growth.sources') };
    }),
    dispose: () => sql.close(),
  };
}
