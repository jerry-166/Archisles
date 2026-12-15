// 纯规则插件：只消费公开事实，不访问数据库、DOM 或宿主内部模块。
export const FOCUS_LABELS = { resume: '简历', project: '项目', knowledge: '知识体系' };

export function inferFocus(name = '') {
  if (/简历/i.test(name)) return 'resume';
  if (/项目/i.test(name) && /梳理|整理|重构|完善|复盘|准备|重写|讲解/.test(name)) return 'project';
  if (/知识体系|知识架构|知识框架/.test(name)) return 'knowledge';
  return '';
}

export function factReference(fact) {
  const type = fact.type, data = fact.data || {};
  let kind = type.startsWith('todo.') ? 'todo' : type.startsWith('study.') || type.startsWith('review.') ? 'material'
    : type.startsWith('interview.') || type.startsWith('offer.') ? 'event' : '';
  let id = String(fact.subject);
  if (type === 'activity') {
    if (id.startsWith('todo:')) { kind = 'todo'; id = id.slice(5); }
    else if (id.startsWith('event:')) { kind = 'event'; id = id.slice(6); }
    else if (data.materialId) kind = 'material';
  }
  return { fact_id: fact.id, kind, id, title: data.title || id, at: fact.at,
    company: kind === 'event' ? data.title || '' : '', group_id: null,
    message_id: kind === 'event' ? data.messageId || '' : '' };
}

export function evaluate(facts, { gapDays = 7 } = {}) {
  const catalog = [], candidates = [];
  const byType = (type) => facts.filter((f) => f.type === type)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
  const add = (id, title, category, description, matching, target = 1, uniqueBy = (f) => f.subject) => {
    const seen = new Set();
    const unique = matching.filter((f) => {
      const key = uniqueBy(f);
      if (seen.has(key)) return false;
      seen.add(key); return true;
    }).sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
    // 达成几条就保存几条来源 ID，展示层再逐条列出来供选择跳转。
    const sources = unique.slice(0, target).map(factReference);
    catalog.push({ id, title, category, description, progress: Math.min(unique.length, target), target, sources });
    if (unique.length < target) return;
    const source = unique[target - 1];
    candidates.push({ key: id, rule_id: id, title, category, occurred_at: source.at,
      reason: description, source_id: source.subject, source_type: source.type,
      historical: !!source.historical, data: { ...(source.data || {}), sources } });
  };
  const stageOf = (f) => f.data?.stage || f.data?.inferredStage || '';
  for (const [stage, label] of [['first', '一面'], ['second', '二面'], ['hr', 'HR 面']]) {
    add(`first.${stage}`, `第一次${label}`, 'first', `已完成并标记的第一次${label}`,
      byType('interview.completed').filter((f) => stageOf(f) === stage));
  }
  add('first.offer', '第一份 offer', 'first', '第一次收到 offer 通知', byType('offer.received'));
  for (const n of [5, 10]) {
    add(`todo.${n}`, `完成 ${n} 个重点事项`, 'cumulative', `累计首次完成 ${n} 个不同的 Top Todo 主事项`, byType('todo.completed'), n);
    add(`review.${n}`, `留下 ${n} 份复盘`, 'cumulative', `累计完成 ${n} 篇个人复盘`, byType('review.completed'), n,
      (f) => f.subject);
    add(`study.${n}`, `学过 ${n} 篇资料`, 'cumulative', `已确认学习 ${n} 篇不同资料`, byType('study.completed'), n);
  }
  for (const [area, label] of Object.entries(FOCUS_LABELS)) {
    add(`focus.${area}.start`, `把目光放回${label}`, 'focus', `将${label}整理列入了重点事项`,
      byType('todo.created').filter((f) => f.data.focusArea === area));
    add(`focus.${area}.done`, `${label}，又清晰了一步`, 'focus', `完成了一次${label}整理`,
      byType('todo.completed').filter((f) => f.data.focusArea === area));
  }
  const activities = byType('activity');
  let previousEnd = null;
  const returnSeen = new Set();
  for (const activity of activities) {
    const start = Date.parse(activity.at);
    if (previousEnd !== null && start - previousEnd >= gapDays * 86400000) {
      // 同一场日程可能同时以行动和日历两种事实进入成长库，只保留一条重新开始记录。
      const identity = `${start}|${activity.data?.title || activity.subject}`;
      if (!returnSeen.has(identity)) {
        returnSeen.add(identity);
        candidates.push({ key: `return:${activity.id}`, rule_id: 'return', title: '恭喜重新开始', category: 'turning',
          occurred_at: activity.at, reason: `间隔至少 ${gapDays} 天后，再次开始了一项行动`,
          source_id: activity.subject, source_type: activity.type, historical: !!activity.historical,
          data: { ...activity.data, gapDays: Math.floor((start - previousEnd) / 86400000), sources: [factReference(activity)] } });
      }
    }
    previousEnd = Math.max(previousEnd ?? start, Date.parse(activity.endAt || activity.at), start);
  }
  const returns = candidates.filter((c) => c.rule_id === 'return').length;
  catalog.push({ id: 'return', title: '恭喜重新开始', category: 'turning',
    description: `两次实际活动间隔至少 ${gapDays} 天，可多次留念`, progress: returns ? 1 : 0, target: 1 });
  for (const f of byType('personal.moment')) {
    candidates.push({ key: `personal:${f.id}`, rule_id: 'personal', title: f.data.title, category: 'personal',
      occurred_at: f.at, reason: f.data.note || '用户记录的关键时刻', source_id: f.subject,
      source_type: f.type, historical: !!f.historical, data: f.data });
  }
  return { catalog, candidates, stats: {
    todos: new Set(byType('todo.completed').map((f) => f.subject)).size,
    reviews: new Set(byType('review.completed').map((f) => f.subject)).size,
    studied: new Set(byType('study.completed').map((f) => f.subject)).size,
    sessions: byType('study.session').length,
  } };
}
