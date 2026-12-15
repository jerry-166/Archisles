export const focusLabels = { resume: '简历', project: '项目', knowledge: '知识体系' };
export function inferFocus(name = '') {
  if (/简历/i.test(name)) return 'resume';
  if (/项目/.test(name) && /梳理|整理|重构|完善|复盘|准备|重写|讲解/.test(name)) return 'project';
  if (/知识体系|知识架构|知识框架/.test(name)) return 'knowledge';
  return '';
}
export function setActionFacts(data, todo, historical = false) {
  data.facts ||= [];
  const details = { title: todo.name, focusArea: todo.focus_area ?? inferFocus(todo.name) };
  const put = (type, at) => {
    const id = `${type}:${todo.id}`;
    const existing = data.facts.find((fact) => fact.id === id);
    if (existing) { existing.data = details; return; }
    data.facts.push({ id, type, subject: todo.id, at, data: details, historical });
  };
  put('todo.created', todo.created_at);
  if (todo.done_at && !todo.first_done_at) todo.first_done_at = todo.done_at;
  if (todo.first_done_at) {
    put('todo.completed', todo.first_done_at);
    const id = `activity:todo:${todo.id}`;
    if (!data.facts.some((fact) => fact.id === id)) data.facts.push({ id, type: 'activity', subject: `todo:${todo.id}`, at: todo.first_done_at, data: details, historical });
  }
}
