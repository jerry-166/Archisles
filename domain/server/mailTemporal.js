const pad = (n) => String(n).padStart(2, '0');
const dayMs = 86400000;
const validDate = (y, m, d) => m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
const dateString = (y, m, d) => y + '-' + pad(m) + '-' + pad(d);
const durationNumber = (value) => {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  let total = 0, current = 0;
  for (const c of value) {
    if (c === '十' || c === '百') { total += (current || 1) * (c === '十' ? 10 : 100); current = 0; }
    else if (digits[c] != null) current = digits[c]; else return NaN;
  }
  return total + current;
};

export function mailDate(value, { receivedAt, allowPast = false } = {}) {
  const source = String(value || '');
  const full = source.match(/(20\d{2})[年月/-](\d{1,2})[月/-](\d{1,2})[日号]?/);
  if (full) {
    const [y, m, d] = full.slice(1).map(Number);
    return validDate(y, m, d) ? { date: dateString(y, m, d), index: full.index, end: full.index + full[0].length, inferredYear: false } : null;
  }
  const short = source.match(/(?<!\d)(\d{1,2})(?:月|[-/])(\d{1,2})(?:[日号]|(?!\d))/);
  if (!short || !Number.isFinite(Date.parse(receivedAt))) return null;
  const ref = Date.parse(receivedAt), year = new Date(ref + 8 * 3600000).getUTCFullYear();
  const [m, d] = short.slice(1).map(Number);
  const options = [year - 1, year, year + 1].filter((y) => validDate(y, m, d)).map((y) => ({ y, delta: (Date.UTC(y, m - 1, d, 12) - ref) / dayMs }))
    .filter((v) => allowPast ? Math.abs(v.delta) <= 180 : v.delta >= -2 && v.delta <= 180);
  if (options.length !== 1) return null;
  return { date: dateString(options[0].y, m, d), index: short.index, end: short.index + short[0].length, inferredYear: true };
}

function timezone(value) {
  const zone = value.match(/(?:UTC|GMT)\s*([+-])(\d{1,2})(?::?(\d{2}))?/i);
  if (zone) {
    const hours = Number(zone[2]), minutes = Number(zone[3] || 0);
    return hours <= 14 && minutes < 60 && (hours < 14 || !minutes) ? zone[1] + pad(hours) + ':' + pad(minutes) : null;
  }
  return /UTC|GMT|美东|美西|太平洋|海外/i.test(value) ? null : '+08:00';
}

function clock(value, date, zone) {
  const m = value.match(/^\s*(?:(?:[（(][^）)]{0,45}[）)]|(?:星期|周)[一二三四五六日天])\s*)*\+?\s*(?:(凌晨|早上|上午|中午|下午|晚上|晚间|晚)\s*)?(\d{1,2})(?:[:：](\d{2})(?:[:：](\d{2}))?|[点时](?:(\d{1,2})分?)?)/);
  if (!m || !date || !zone) return null;
  let hour = Number(m[2]), minute = Number(m[3] || m[5] || 0), second = Number(m[4] || 0);
  if (m[1] && /下午|晚/.test(m[1]) && hour < 12) hour += 12;
  if (m[1] === '凌晨' && hour === 12) hour = 0;
  if (hour > 24 || minute > 59 || second > 59 || hour === 24 && (minute || second)) return null;
  if (hour === 24) { date = new Date(Date.parse(date + 'T00:00:00Z') + dayMs).toISOString().slice(0, 10); hour = 0; }
  return { iso: date + 'T' + pad(hour) + ':' + pad(minute) + ':' + pad(second) + zone, date, end: m[0].length };
}

export function mailDateTime(value, { receivedAt, date, allowPast = false } = {}) {
  const source = String(value || ''), zone = timezone(source.slice(0, 220));
  if (!zone) return null;
  const onlyClock = date && clock(source, date, zone);
  if (onlyClock) return onlyClock;
  const found = mailDate(source, { receivedAt, allowPast });
  if (!found) return null;
  const tail = source.slice(found.end);
  const closing = tail.match(/^\s*[）)]\s*(?=(?:上午|下午|晚上|中午)?\s*\d{1,2}(?:[:：点时]))/);
  const skipped = closing?.[0].length || 0;
  const result = clock(tail.slice(skipped), found.date, zone);
  return result ? { ...result, end: found.end + skipped + result.end, index: found.index, inferredYear: found.inferredYear } : null;
}

export function extractMailTemporal(message, { subject, body, eventType, action }) {
  body = body.replace(/(\d[年月])[-－](?=\d)/g, '$1').replace(/(\d[日号])[-－](?=\d{1,2}(?:时|点|[:：]))/g, '$1')
    .replace(/(\d时)[-－](?=\d{1,2}分)/g, '$1').replace(/(20\d{2}[-/]\d{1,2}[-/]\d{1,2})[，,]\s*(?=\d{1,2}[:：])/g, '$1 ');
  const options = { receivedAt: message.received_at };
  const fields = (labels) => [...body.matchAll(new RegExp('(?:' + labels + ')(?:\\s*[（(\\[][^\\n）)\\]]{0,50}[）)\\]])?\\s*(?:[:：]|为|是)?\\s*', 'g'))]
    .map((m) => ({ prefix: body.slice(Math.max(0, m.index - 5), m.index), value: body.slice(m.index + m[0].length, m.index + m[0].length + 220) }));
  const immediateDate = (f) => {
    const date = mailDate(f.value, options);
    return date && !f.value.slice(0, date.index).replace(/北京时间|预计|定于|[:：\s]/g, '').trim() ? date : null;
  };
  const dateField = fields('(?:面试|笔试|考试|测评)日期').map(immediateDate).find(Boolean);
  const subjectDate = mailDate(subject, options)?.date;
  const timeDate = fields('(?:面试|笔试|考试|测评)时间').map(immediateDate).find(Boolean);
  const announced = eventType === 'written_test' && /具体安排将另行通知/.test(body) && body.match(/定于\s*((?:20\d{2}年)?\d{1,2}月\d{1,2}日)举行/);
  const interviewDate = dateField?.date || subjectDate || timeDate?.date || (announced ? mailDate(announced[1], options)?.date : null);
  const declaredDate = interviewDate || mailDate(body.slice(0, 650), options)?.date;
  const parsedField = (labels, date = declaredDate, allowPast = false) => fields(labels).map((f) => ({ ...f, parsed: mailDateTime(f.value, { ...options, date, allowPast }) }))
    .find((f) => f.parsed && !/(?:模拟|原|调整前|变更前)$/.test(f.prefix)
      && !f.value.slice(0, f.parsed.index || 0).replace(/[（(\[][^）)\]]*[）)\]]/g, '').replace(/北京时间|预计|定于|约在|[:：\s]/g, '').trim());
  const actual = parsedField('(?:调整后|变更后|新的?)(?:面试|笔试|考试|测评)?时间', declaredDate, true)
    || parsedField('正式(?:考试|笔试|面试)时间', declaredDate, true) || parsedField('(?:面试|考试|笔试|测评)(?:开始)?时间(?:段)?|开始时间|(?:笔试|考试|测评)有效期|作答时间', declaredDate, true)
    || parsedField('(?:面试|考试|笔试|测评)(?:将|定)于', declaredDate, true)
    || parsedField('(?:^|\n)\\s*[·•-]\\s*时间');
  let startsAt = actual?.parsed.iso || null, endsAt = null;
  if (actual) {
    const remainder = actual.value.slice(actual.parsed.end);
    const range = remainder.match(/^\s*[-—–−~至]+\s*([\s\S]+)/);
    if (range) endsAt = mailDateTime(range[1], { ...options, date: actual.parsed.date })?.iso || null;
  }
  const finish = parsedField('(?:考试|笔试|面试|测评)结束时间|(?:^|\n)\\s*结束时间');
  if (finish) endsAt = finish.parsed.iso;
  const agenda = (label) => {
    const match = body.match(new RegExp('(?:^|\\n)\\s*(?:\\d{1,2}[、.．]\\s*)?' + label + '\\s*[:：]\\s*([^\\n]+)'));
    return match ? mailDateTime(match[1], { ...options, date: declaredDate }) : null;
  };
  const agendaInterview = agenda('面试');
  if (!startsAt && agendaInterview) {
    startsAt = agendaInterview.iso;
    const line = body.match(/(?:^|\n)\s*(?:\d{1,2}[、.．]\s*)?面试\s*[:：]\s*([^\n]+)/)?.[1];
    const range = line?.slice(agendaInterview.end).match(/^\s*[-—–~至]+\s*([\s\S]+)/);
    endsAt = range ? mailDateTime(range[1], { ...options, date: agendaInterview.date })?.iso || null : null;
  }
  const agendaArrival = agenda('签到');
  const checkIn = parsedField('签到(?:开始)?时间') || (agendaArrival ? { parsed: agendaArrival } : null);
  let checkClose = parsedField('签到截止时间', checkIn?.parsed.date || declaredDate);
  if (!checkClose && agendaArrival) {
    const line = body.match(/(?:^|\n)\s*(?:\d{1,2}[、.．]\s*)?签到\s*[:：]\s*([^\n]+)/)?.[1];
    const range = line?.slice(agendaArrival.end).match(/^\s*[-—–~至]+\s*([\s\S]+)/);
    const parsed = range && mailDateTime(range[1], { ...options, date: agendaArrival.date });
    if (parsed) checkClose = { parsed };
  }
  const previous = fields('(?:原|调整前|变更前)(?:面试|笔试|考试|测评)?时间').map((f) => mailDateTime(f.value, { ...options, allowPast: true })).find(Boolean);
  let windowStart = null, windowEnd = null;
  for (const field of fields('(?:面试|考试|笔试)(?:时间|日期)|面试预计于')) {
    const date = mailDate(field.value, options); if (!date) continue;
    const tail = field.value.slice(date.end).match(/^\s*[-—至]+\s*(?:(\d{1,2})月)?(\d{1,2})[日号]/);
    if (!tail) continue;
    const [year, month] = date.date.split('-').map(Number), endMonth = Number(tail[1] || month), endDay = Number(tail[2]);
    const end = dateString(year, endMonth, endDay);
    if (validDate(year, endMonth, endDay) && end >= date.date) { windowStart = date.date; windowEnd = end; break; }
  }
  let responseDue = null, actionDue = null, actionDueKind = null;
  const loginHours = body.match(/请在\s*(\d{1,3})\s*小时内(?:使用电脑)?登录/);
  if (eventType === 'assessment' && loginHours) actionDueKind = 'login';
  if (eventType === 'supporting_material' && /需要您的授权/.test(body) && /个人数据|数据跨境/.test(body)) actionDueKind = 'privacy_consent';
  const preparationActions = [];
  const timeOptions = [];
  if (action === 'booking_request' && eventType === 'written_test') for (const match of body.matchAll(/考试信息\d+[｜|]\s*时间\s*[:：]\s*([^\n]+)/g)) {
    const start = mailDateTime(match[1], { ...options, allowPast: true });
    const tail = start && match[1].slice(start.end).match(/^\s*[-—–~至]+\s*([\s\S]+)/);
    const end = tail && mailDateTime(tail[1], { ...options, date: start.date, allowPast: true });
    if (start && end && Date.parse(end.iso) > Date.parse(start.iso) && timeOptions.length < 12) {
      const item = { starts_at: new Date(start.iso).toISOString(), ends_at: new Date(end.iso).toISOString() };
      if (!timeOptions.some((o) => o.starts_at === item.starts_at && o.ends_at === item.ends_at)) timeOptions.push(item);
    }
  }
  let asynchronous = eventType === 'interview' && (/录制.{0,8}面试|录播面试|无真人面试官/.test(body)
    || !startsAt && /AI(?:测评)?面试/i.test(subject + body) && /(?:小时|天|日)(?:之)?内\s*完成/.test(body)
    || !startsAt && /(?:小时|天|日)(?:之)?内\s*完成\s*(?:A[Iil]\s*)?面试/.test(body)
    || /AI面试/i.test(subject + body) && (/小程序作答|网页作答|独立完成|进行作答/.test(body) && Date.parse(endsAt) - Date.parse(startsAt) > 4 * 3600000
      || /在规定时间内完成作答/.test(body) && Date.parse(endsAt) - Date.parse(startsAt) > 4 * 3600000
      || !startsAt && /之前(?:尽快|及时)?完成面试/.test(body) && /登录后即可开始|点击按钮直接开始/.test(body)
      || !startsAt && /小程序作答|网页作答/.test(body) && /收到邮件的?\s*\d+\s*小时内完成作答/.test(body)
      || !startsAt && /有效期内可以随时面试/.test(body)));
  const complete = (at) => {
    if ((['assessment', 'written_test'].includes(eventType) || asynchronous) && !['booking_request', 'booking_confirmation', 'rsvp_request'].includes(action)) {
      if (!endsAt) endsAt = at;
    } else if (!responseDue) responseDue = at;
  };
  const dates = /(?:20\d{2}[年月/-]\d{1,2}[月/-]\d{1,2}[日号]?|\d{1,2}月\d{1,2}[日号])/g;
  for (const match of body.matchAll(dates)) {
    const parsed = mailDateTime(body.slice(match.index, match.index + 160), options);
    if (!parsed || parsed.iso === startsAt || parsed.iso === endsAt || parsed.iso === checkIn?.parsed.iso || parsed.iso === checkClose?.parsed.iso) continue;
    const boundary = Math.max(...['\n', '。', '，', ',', '；', ';'].map((p) => body.lastIndexOf(p, match.index)));
    const before = body.slice(Math.max(boundary + 1, match.index - 70), match.index), after = body.slice(match.index + parsed.end, match.index + parsed.end + 70).split(/[\n。，,；;]/)[0];
    if (/签到/.test(before)) continue;
    if (/个人信息收集|使用授权/.test(before + after) && /授权/.test(body.slice(0, 700))) { actionDue = parsed.iso; actionDueKind = 'privacy_consent'; continue; }
    // 材料发送/提交类期限是准备动作，不是对面试邀约的回复截止。
    // 这里不能只看 eventType=supporting_material：面试/笔试通知里的
    // “以上材料请于 X 前发送至…” 同样会落到日期循环，若按普通截止处理会写入
    // response_due_at 并覆盖真实的回复期限。
    const nearby = before + after;
    const materialObject = /材料|资料|证明|证件|证书|成绩单|登记表|申请表|附件|文件|扫描件|作品集/.test(nearby);
    const materialSend = /发送|发至|发到|提交|上传|回传|补交|寄送|提供|递交/.test(nearby);
    const materialDeadline = /截止|最晚|之前|前/.test(nearby);
    if (eventType === 'supporting_material' && materialObject && /上传|提交|更新|截止/.test(nearby)
      || materialObject && materialSend && materialDeadline) {
      actionDue = parsed.iso; actionDueKind = 'submit_materials'; continue;
    }
    if (/准时(?:参加|线上开考)|正式开考/.test(after) && ['assessment', 'written_test'].includes(eventType)) { startsAt ||= parsed.iso; continue; }
    if (/参加$/.test(before) && /^\s*的(?:线上|在线)?(?:笔试|面试|考试)/.test(after)) { startsAt ||= parsed.iso; continue; }
    if (['assessment', 'written_test'].includes(eventType) && /测评|考试|笔试|测试/.test(before) && /^\s*(?:开启|生效|开放|开始)/.test(after)) { startsAt ||= parsed.iso; continue; }
    if (/准考证|打印|考点预约|预约考点/.test(before + after) || /准考证/.test(subject) && /登录/.test(after)) {
      const range = body.slice(match.index + parsed.end, match.index + parsed.end + 100).match(/^\s*[-—–−~至]+\s*([\s\S]+)/);
      const finish = range && mailDateTime(range[1], { ...options, date: parsed.date });
      actionDue = finish?.iso || parsed.iso; actionDueKind = /预约/.test(before + after) ? 'reserve_site' : 'print_ticket';
      // 新的复合动作结构统一使用UTC ISO，保持跨来源、跨字段的序列化一致。
      const dueAt = new Date(actionDue).toISOString();
      if (!preparationActions.some((a) => a.kind === actionDueKind && a.due_at === dueAt)) preparationActions.push({ kind: actionDueKind, opens_at: finish ? new Date(parsed.iso).toISOString() : null, due_at: dueAt });
    }
    else if (/入群|加入.{0,60}群/.test(before + after)) { actionDue = parsed.iso; actionDueKind = 'join_group'; }
    else if (/回复|确认|预约|答复|问卷|填写/.test(before + after) || ['booking_request', 'booking_confirmation', 'rsvp_request'].includes(action)
      || /截止时间/.test(before) && /预约界面|我要预约/.test(body.slice(Math.max(0, match.index - 180), match.index))) responseDue ||= parsed.iso;
    else if (/截止|最晚|(?<!邀)请|将于|有效|失效|关闭|完成|之前|即日起至/.test(before + after)
      || /^\s*(?:之前|前)\s*(?:完\s*成|作答|提交)/.test(body.slice(match.index + parsed.end, match.index + parsed.end + 70))) complete(parsed.iso);
  }
  const relative = /(?:收到(?:本|此)?(?:(?:AI|Al)?(?:测评|面试)){0,2}(?:邮件|通知|链接|offer|邀请|测评)(?:后(?:的)?|的)?|邮件触达(?:后)?)\s*[【\[]?([\d零一二两三四五六七八九十百]{1,3})\s*(小时|h|个自然日|自然日|天|日|周)(?:之)?(?:内)?[】\]]?/gi;
  for (const match of body.matchAll(relative)) {
    if (!Number.isFinite(Date.parse(message.received_at)) || /建议|尽量/.test(body.slice(Math.max(0, match.index - 10), match.index))) continue;
    const after = body.slice(match.index + match[0].length, match.index + match[0].length + 45);
    const hours = durationNumber(match[1]) * (/^(?:小时|h)$/i.test(match[2]) ? 1 : match[2] === '周' ? 168 : 24);
    if (!hours || hours > 24 * 180) continue;
    const at = new Date(Date.parse(message.received_at) + hours * 3600000).toISOString();
    if (/回复|确认|预约|接受offer|拒绝offer/i.test(after)) responseDue ||= at;
    else complete(at);
  }
  const sentRelative = body.match(/自(?:发送邮件|邮件发送)(?:之时)?起\s*(\d{1,3})\s*(小时|天|日)(?:内)?有效/);
  if (sentRelative && Number.isFinite(Date.parse(message.sent_at))) {
    const hours = Number(sentRelative[1]) * (sentRelative[2] === '小时' ? 1 : 24);
    if (hours > 0 && hours <= 24 * 180) complete(new Date(Date.parse(message.sent_at) + hours * 3600000).toISOString());
  }
  const activeRelative = body.match(/自测评发起之日起\s*([\d零一二两三四五六七八九十百]{1,3})\s*(天|日)(?:之)?内有效/);
  if (activeRelative && startsAt && !endsAt) endsAt = new Date(Date.parse(startsAt) + durationNumber(activeRelative[1]) * dayMs).toISOString();
  const nextDay = body.match(/(?:明日|明天)\s*(\d{1,2}(?:[:：]\d{2}|点(?:\d{1,2}分?)?))[^。\n]{0,15}回复/);
  if (nextDay && Number.isFinite(Date.parse(message.received_at))) {
    const date = new Date(Date.parse(message.received_at) + 8 * 3600000 + dayMs).toISOString().slice(0, 10);
    responseDue ||= mailDateTime(nextDay[1], { ...options, date })?.iso || null;
  }
  const validity = body.match(/(?:链接|测评|面试)(?:链接)?有效期(?:为|是|[:：])?\s*(\d{1,3})\s*个?\s*(小时|自然日|天|日)/)
    || body.match(/(?:链接|测评)\s*(\d{1,3})\s*(小时|自然日|天|日)(?:之)?内有效/);
  const completion = body.match(/(?:请(?:[你您])?(?:尽快)?(?:点击下方链接)?(?:于|在))\s*([\d零一二两三四五六七八九十百]{1,3})\s*(小时|天|日)(?:之)?内(?:作答)?完成/);
  const applicationDuration = body.match(/(?:网申|投递)(?:成功)?后\s*(\d{1,3})\s*小时内完成/);
  const firstReceipt = body.match(/首次收到测评邮件后开始生效[，,]\s*有效期([\d零一二两三四五六七八九十百]{1,3})(?:天|日)/);
  const completionAnchor = firstReceipt ? 'first_receipt' : applicationDuration ? 'application' : completion && /登录后[^。\n]{0,80}请在/.test(body) ? 'login' : null;
  const availability = !startsAt && !endsAt && (/打开链接即视[为作]开启测试|点击.{0,12}(?:开始测试|开始考试)|随时.{0,8}(?:测试|作答)/.test(body)
    || ['assessment', 'written_test'].includes(eventType) && /请点击链接答题|尽快作答/.test(body) && !/后续.*(?:发送|通知)|另行通知/.test(body.slice(0, 600))) ? 'on_demand' : null;
  const attachmentTime = message.attachment_facts?.interview_time;
  if (!startsAt && attachmentTime && interviewDate) startsAt = mailDateTime(attachmentTime, { ...options, date: interviewDate })?.iso || null;
  if (action === 'booking_request') { startsAt = null; endsAt = null; }
  const workdays = body.match(/(?:请|务必|需要)[^。\n]{0,25}?(\d{1,2})\s*个?工作日内\s*完成[^。\n]{0,50}?(?:作答|测评|笔试|考试|面试)/)?.[1]
    || body.match(/(?:收到|接收)(?:本|此)?邮件后的?\s*(\d{1,2})\s*个?工作日内/)?.[1];
  const dateDeadline = fields('(?:测评链接)?有效期截至|(?:测评|笔试|考试|面试)截止日期').map((f) => !mailDateTime(f.value, options) && mailDate(f.value, options)).find(Boolean);
  return { starts_at: startsAt, ends_at: endsAt, response_due_at: responseDue, previous_starts_at: previous?.iso || null,
    completion_due_workdays: workdays ? Number(workdays) : null,
    completion_validity_hours: validity?.[2] === '小时' ? Number(validity[1]) : null,
    completion_validity_days: firstReceipt ? durationNumber(firstReceipt[1]) : validity && validity[2] !== '小时' ? Number(validity[1]) : null,
    completion_due_hours: applicationDuration ? Number(applicationDuration[1]) : completion?.[2] === '小时' ? durationNumber(completion[1]) : null,
    completion_due_days: completion && completion[2] !== '小时' ? durationNumber(completion[1]) : null,
    completion_due_anchor: completionAnchor,
    deadline_on: dateDeadline?.date || null,
    check_in_at: checkIn?.parsed.iso || null, check_in_closes_at: checkClose?.parsed.iso || null,
    action_due_at: actionDue, action_due_kind: actionDueKind, interview_mode: asynchronous ? 'asynchronous' : null, availability,
    action_due_hours: actionDueKind === 'login' && loginHours ? Number(loginHours[1]) : null,
    preparation_actions: preparationActions,
    time_options: timeOptions,
    starts_on: interviewDate || null, date_window_start: windowStart, date_window_end: windowEnd };
}
