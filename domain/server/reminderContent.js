import { eventActionTime, eventActionKind } from './mailEventFacts.js';

const typeLabels = { interview: '面试', written_test: '笔试', assessment: '测评', offer: '录用通知' };
const formatTime = (value) => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + '（北京时间）' : '待通知';

export function reminderContent(event) {
  const kind = eventActionKind(event);
  const action = kind === 'check_in' ? '签到' : kind === 'deadline' ? '完成截止' : kind === 'start' ? '开始' : '时间待定';
  const subject = `[校招提醒] ${event.company} ${typeLabels[event.event_type] || '日程'} · ${action} ${formatTime(eventActionTime(event))}`;
  const lines = [`公司：${event.company}`, `岗位：${event.position || '未注明'}`];
  if (event.shared_members?.length > 1) lines.push('本次为共用笔试，同时关联：', ...event.shared_members.map((member) => `${member.company} · ${member.position || '岗位未注明'}`));
  if (event.check_in_at) lines.push(`签到时间：${formatTime(event.check_in_at)}`);
  if (event.check_in_closes_at) lines.push(`签到截止：${formatTime(event.check_in_closes_at)}`);
  lines.push(`${event.interview_mode === 'asynchronous' || event.availability === 'on_demand' ? '开放时间' : '开始时间'}：${formatTime(event.start_time)}`);
  if (event.end_time) lines.push(`${!event.start_time || event.interview_mode === 'asynchronous' || event.availability === 'on_demand' ? '完成截止' : '结束时间'}：${formatTime(event.end_time)}`);
  lines.push(`地点/形式：${event.location || '-'} (${event.format || '-'})`, `HR：${event.hr_name || '-'} ${event.hr_phone || ''}`);
  if (event.source_url) lines.push(`链接：${event.source_url}`);
  if (event.event_type === 'interview' && event.advice) lines.push('', '备考建议：', event.advice);
  return { subject, text: lines.join('\n') };
}
