import { mailFactsText } from './mailBody.js';

const separatePositions = (value) => {
  const parts = []; let start = 0, depth = 0;
  for (let i = 0; i < value.length; i++) {
    if ('（(【['.includes(value[i])) depth++;
    if ('）)】]'.includes(value[i])) depth = Math.max(0, depth - 1);
    if (!depth && /[,，、]/.test(value[i])) { parts.push(value.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(value.slice(start).trim()); return parts.filter(Boolean);
};

export function extractMailRecords(message, candidate, extractSingle) {
  if (!candidate.relevant || !candidate.company) return candidate;
  const body = mailFactsText(message.text);
  const tests = [...body.matchAll(/(?:^|\n)\s*测试[一二三四五六1-6]\s*[:：]\s*([^\n]+)/g)];
  if (candidate.event_type === 'assessment' && tests.length >= 2 && tests.length <= 6 && !/任选|任意一项|选择其中/.test(body.slice(0, tests[0].index))) {
    const records = tests.map((section, i) => {
      const paragraph = body.slice(section.index, tests[i + 1]?.index || body.length).trim();
      const title = section[1].trim();
      const parsed = extractSingle({ ...message, subject: candidate.company + '测评通知', text: '公司：' + candidate.company + '\n' + paragraph });
      return { ...parsed, record_key: 'assessment_' + (i + 1), company: candidate.company, position: candidate.position, assessment_title: title,
        source_quote: paragraph, relevant: true, needs_review: true };
    });
    return { ...candidate, records, ambiguous: false, needs_review: true };
  }
  const sections = [...body.matchAll(/(?:^|\n)\s*(笔试|初面|AI面试|面试|测评)为([^。\n]{1,50})形式[。；;]/g)];
  const types = new Set(sections.map((m) => m[1] === '笔试' ? 'written_test' : m[1] === '测评' ? 'assessment' : 'interview'));
  if (sections.length >= 2 && sections.length <= 12 && types.size > 1) {
    const counters = new Map();
    const records = sections.map((section, i) => {
      const paragraph = body.slice(section.index, sections[i + 1]?.index || body.length).trim().split(/\n\s*\n/)[0];
      const label = section[1] === '初面' || section[1] === 'AI面试' ? '面试' : section[1];
      const normalized = paragraph.replace(/。\s*将于/, '。\n' + label + '时间：');
      const parsed = extractSingle({ ...message, subject: candidate.company + label + '通知', text: '公司：' + candidate.company + '\n' + normalized });
      const count = (counters.get(parsed.event_type) || 0) + 1; counters.set(parsed.event_type, count);
      const record = { ...parsed, record_key: parsed.event_type + '_' + count, company: candidate.company, position: candidate.position,
        source_quote: paragraph, relevant: true };
      if (label === '面试' && /AI面试/.test(paragraph) && /任意时间段/.test(paragraph)) record.interview_mode = 'asynchronous';
      if (section[1] === '初面') record.round = { ...record.round, ordinal: 1 };
      const condition = body.match(/如[你您]已经参加过[^。\n]{0,100}现场初面[^。\n]{0,100}不再安排[^。\n]{0,60}AI初面/);
      if (record.event_type === 'interview' && condition) {
        record.participation_condition = 'unless_onsite_initial_completed'; record.condition_text = condition[0];
      }
      return record;
    });
    return { ...candidate, records, ambiguous: false, needs_review: records.some((r) => r.needs_review) };
  }
  const list = body.match(/(?:您的)?入围岗位为\s*[:：]?\s*([^\n。]+)/)?.[1];
  const roles = list && separatePositions(list);
  if (candidate.event_type === 'written_test' && roles?.length >= 2 && roles.length <= 12 && /统一(?:线下|线上|在线)?考试|共用.{0,10}(?:笔试|考试)|仅需参加一次笔试/.test(body)) {
    const record = { ...candidate, record_key: 'written_test_1', positions: roles, position: null, shared_within_source: true,
      source_quote: '入围岗位为：' + list };
    return { ...candidate, position: null, records: [record], ambiguous: false };
  }
  return candidate;
}
