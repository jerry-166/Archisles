/**
 * 微信群消息 → 招聘候选的确定性规则抽取（阶段 1，不依赖 AI）。
 *
 * 目标不是「一条都不漏」，而是把群里明显是招聘的文本稳定抽成结构化字段，并按置信度分流：
 *   ≥ 0.7 直接入库（0.7–0.85 黄色提示，≥0.85 绿色）；< 0.7 进待确认队列（红色），人工确认后再入库。
 * 进入 AI 阶段后，这里抽出来的字段会作为兜底与对照；原文只留 200 字以内的证据片段。
 *
 * 注意：这里是纯函数，不读写数据库、不联网，方便单测和离线复用。
 */

import {
  DEFAULT_WECHAT_MESSAGE_TYPES, isMessageTypeAllowed, normalizeMessageTypes, normalizeRenderType,
} from './wechat-filter.js';

const MAX_SNIPPET = 200;

const BLACKLIST = ['接龙', '拼单', '拼团', '团购', '红包', '外卖', '砍价', '投票', '问卷', '抽奖', '刷单',
  '代课', '二手', '拼车', '租房', '转让', '优惠券', '满减', '秒杀', '兼职日结', '代拿快递', '帮点'];
const STRONG_WORDS = ['校招', '秋招', '春招', '校园招聘', '招聘', '招募', '宣讲会', '宣讲', '双选会', '网申',
  '内推', '补录', '实习生', '暑期实习', '寒假实习'];
const WEAK_WORDS = ['岗位', '职位', '投递', '简历', '笔试', '面试', 'offer', '应届', '届', '薪资', '待遇', '专业不限'];

const COMPANY_SUFFIXES = '股份有限公司|有限责任公司|有限公司|集团|公司|银行|研究院|研究所|软件|网络|信息技术|电子|通信|制药|医药|地产|建设|工程|控股|股份|制造|智能|教育|事务所|设计院|实验室|航空|航天|铁路|电网|烟草|石油|石化|能源|证券|基金|汽车|化工|材料|新能源|生物|食品|物流|港口|矿业|钢铁|机械|电气|自动化|半导体|芯片|光电|电池|环保|传媒|投资|资产|保险';
const COMPANY_SUFFIX_TEST = new RegExp(`(?:${COMPANY_SUFFIXES})`);
const COMPANY_SUFFIX_END = new RegExp(`(?:${COMPANY_SUFFIXES})$`);
const LEAD_NOISE = /^(?:我们|我校|学校|学院|同学们?|各位|大家|请|欢迎|参加|举办|举行|开展|启动|发布|转发|通知|关于|本次|此次|有意向的?|感兴趣的同学?|可以|邀请|联合|携手|新增|重磅|最新|今日|快讯|速递|汇总|@)+/;
const GENERIC_NAMES = /^(?:招聘|校招|秋招|春招|宣讲|宣讲会|内推|实习|求职|通知|公告|岗位|职位|招聘会|双选会|空中宣讲|就业|温馨提示|重要|好消息|福利|干货|合集|汇总|速递|提醒|更新|新增|热招|急招|诚聘|官方|免费|公益|简章|启事|指南|攻略|名单|结果|时间|地点|链接|附件|详情|报名|入职|面经|笔试|面试|答疑|直播|专场|双选)$/;
const ROLE_PATTERN = '工程师|管培生|培训生|专员|研究员|设计师|经理|实习生|助理|顾问|架构师|分析师|策划师?|运营|销售|开发|算法|测试|运维|产品经理|讲师|教师|技术员|实验员|主管|总监|代表';
const CITY_PATTERN = /(?:北京|上海|深圳|广州|杭州|成都|武汉|南京|西安|天津|苏州|青岛|烟台|重庆|厦门|长沙|合肥|郑州|济南|大连|沈阳|哈尔滨|长春|昆明|贵阳|福州|南昌|太原|石家庄|宁波|无锡|珠海|东莞|佛山|香港|澳门|雄安|海南|远程办公|线上)/g;
const URL_RE = /https?:\/\/[^\s，。；、）)】\]"'<>]+/g;

const text = (value, max = 2000) => String(value ?? '').trim().slice(0, max);
const pad = (value) => String(value).padStart(2, '0');

export function deriveRenderType(raw = {}) {
  if (raw.renderType) return normalizeRenderType(raw.renderType, 'other');
  const type = Number(raw.type);
  if (type === 1) return 'text';
  if (type === 3) return 'image';
  if (type === 34) return 'voice';
  if (type === 43 || type === 62) return 'video';
  if (type === 47) return 'emoji';
  if (type === 48) return 'location';
  if (type === 50) return 'voip';
  if (type === 49) return 'link';
  if (type === 10000 || type === 12000 || type === 266287972401) return 'system';
  return 'other';
}

function parseRecordItems(value) {
  let items = value;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch { return null; }
  }
  if (items && !Array.isArray(items) && Array.isArray(items.items)) items = items.items;
  if (!Array.isArray(items)) return null;
  return items.filter((item) => item && typeof item === 'object').slice(0, 100);
}

/** WDA 原始消息 → 统一字段；serverIdStr 是消息级去重键，createTime 是秒级时间戳。 */
export function normalizeMessage(raw = {}) {
  const serverId = text(raw.serverIdStr || raw.serverId || raw.id || raw.localId || '', 200);
  let msgTime = '';
  const createTime = Number(raw.createTime);
  if (Number.isFinite(createTime) && createTime > 0) msgTime = new Date(createTime * 1000).toISOString();
  else if (raw.createTime) msgTime = String(raw.createTime);
  return {
    server_id: serverId,
    msg_time: msgTime,
    render_type: deriveRenderType(raw),
    msg_type: Number.isFinite(Number(raw.type)) ? Number(raw.type) : null,
    sender: text(raw.senderDisplayName || raw.senderNickname || raw.senderUsername || '', 100),
    content: text(raw.content ?? '', 20000),
    title: text(raw.title ?? '', 500),
    url: text(raw.url ?? '', 2000),
    image_url: text(raw.imageUrl ?? raw.thumbUrl ?? '', 2000),
    record_items: parseRecordItems(raw.recordItem ?? raw.recordItems),
  };
}

/** 文本按编号/序号拆成多场宣讲会；拆不开就整段返回。 */
export function splitChunks(value) {
  let cleaned = String(value || '').replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return [];
  // 同一行里用空格隔开的「1. … 2. …」先断行
  const inlineNumbered = cleaned.match(/\s(?=(?:\d{1,2}[.、)）]|[①②③④⑤⑥⑦⑧⑨⑩]))/g);
  if (inlineNumbered && inlineNumbered.length >= 1) cleaned = cleaned.replace(/\s(?=(?:\d{1,2}[.、)）]|[①②③④⑤⑥⑦⑧⑨⑩]))/g, '\n');
  const lines = cleaned.split('\n');
  const numbered = /^\s*(?:\d{1,2}[.、)）]|[①②③④⑤⑥⑦⑧⑨⑩]|\[\d{1,2}\]|【\d{1,2}】|第[一二三四五六七八九十\d]+[场家个])\s*/;
  const starts = lines.map((line) => numbered.test(line));
  if (starts.filter(Boolean).length >= 2) {
    const chunks = [];
    let current = [];
    lines.forEach((line, index) => {
      if (starts[index] && current.length) {
        const textOfChunk = current.join('\n').trim();
        if (textOfChunk) chunks.push(textOfChunk);
        current = [];
      }
      current.push(line);
    });
    if (current.length) {
      const textOfChunk = current.join('\n').trim();
      if (textOfChunk) chunks.push(textOfChunk);
    }
    const useful = chunks.filter((chunk) => chunk.length >= 12);
    if (useful.length >= 2) return useful;
  }
  return [cleaned];
}

export function cleanCompany(value) {
  let name = String(value || '').replace(/^[\s【】\[\]（）()"“”'‘’]+|[\s【】\[\]（）()"“”'‘’]+$/g, '');
  name = name.replace(/^(?:公司名称|单位名称|企业名称|公司|单位|企业)\s*[:：]\s*/, '');
  name = name.replace(/[\s\-—·|｜:：(（].*$/, '');
  name = name.replace(/(?:20\d{2}\s*届?|\d{1,2}\s*届).*$/, '');
  name = name.replace(/(?:校园招聘|校招|秋招|春招|补录|招聘|招募|宣讲会?|双选会|专场|空中宣讲|实习生?|管培生?|网申|热招|急招|诚聘|启事|公告|简章|信息|汇总|合集).*$/, '');
  name = name.replace(LEAD_NOISE, '').replace(/[、,，.。]+$/, '').trim();
  return name.slice(0, 40);
}

function isLikelyCompanyName(name, { allowPlain = false } = {}) {
  if (!name || name.length < 2 || name.length > 30) return false;
  if (/[0-9]{6,}/.test(name)) return false;
  if (GENERIC_NAMES.test(name)) return false;
  if (/(?:大学|学院|就业指导|就业中心|服务中心|学生会|社团|协会|团委|教务处|招生就业|委员会|人民政府|教育局)/.test(name)) return false;
  if (/^(?:202\d|\d{1,2}届|第[一二三四五六七八九十\d]+)/.test(name)) return false;
  if (/(?:工程师|管培生|培训生|专员|实习生|助理|顾问|设计师|研究员|岗位|职位)$/.test(name)) return false;
  if (/(?:工程师|前端|后端|开发岗|研发岗|测试岗|算法岗)/.test(name)) return false;
  return allowPlain || COMPANY_SUFFIX_TEST.test(name);
}

export function findCompany(rawText) {
  const body = String(rawText || '');
  for (const match of body.matchAll(/【([^】\n]{2,40})】/g)) {
    const name = cleanCompany(match[1]);
    if (isLikelyCompanyName(name, { allowPlain: true })) return name;
  }
  for (const match of body.matchAll(/(?:公司名称|单位名称|企业名称|公司|单位|企业)\s*[:：]\s*([^\n，,。；;（(【\[]{2,40})/g)) {
    const name = cleanCompany(match[1]);
    if (isLikelyCompanyName(name, { allowPlain: true })) return name;
  }
  for (const segment of body.split(/[^\u4e00-\u9fa5A-Za-z0-9]+/)) {
    if (segment.length < 4) continue;
    const trimmed = segment.replace(LEAD_NOISE, '');
    const match = new RegExp(`^([\\u4e00-\u9fa5A-Za-z0-9]{1,16}?(?:${COMPANY_SUFFIXES}))`).exec(trimmed);
    if (!match) continue;
    const name = cleanCompany(match[1]);
    if (isLikelyCompanyName(name)) return name;
  }
  return '';
}

export function cleanPosition(value) {
  let name = String(value || '').split(/[，,。；;（(【\[\s]/)[0];
  name = name.replace(/^(?:招聘|诚聘|急招|热招|招募|校招|秋招|春招|校园招聘|岗位|职位|实习生?招聘|负责|参与|担任|招收|面向|诚招|需要|急需|大量|长期|现)+/, '').trim();
  return name.length >= 2 ? name.slice(0, 50) : '';
}

export function findPosition(rawText) {
  const body = String(rawText || '');
  const labeled = /(?:招聘岗位|招聘职位|职位名称|岗位名称|岗位|职位|招聘)\s*[:：]\s*([^\n。；;]{2,60})/.exec(body);
  if (labeled) {
    const value = cleanPosition(labeled[1]);
    if (value) return value;
  }
  const results = [];
  const re = new RegExp(`(?:^|[^\\u4e00-\\u9fa5A-Za-z0-9])([\\u4e00-\\u9fa5A-Za-z0-9+./]{1,12}(?:${ROLE_PATTERN}))`, 'g');
  for (const match of body.matchAll(re)) {
    const value = cleanPosition(match[1]);
    if (!value) continue;
    if (results.some((item) => item.includes(value) || value.includes(item))) continue;
    results.push(value);
    if (results.length >= 3) break;
  }
  return results.join('、');
}

export function findDegree(rawText) {
  const body = String(rawText || '');
  if (/本科/.test(body)) return 'bachelor';
  if (/硕士|研究生/.test(body)) return 'master';
  if (/博士/.test(body)) return 'phd';
  if (/大专|专科/.test(body)) return 'associate';
  return '';
}

export function findMajor(rawText) {
  const body = String(rawText || '');
  const labeled = /(?:专业要求|专业方向|需求专业|面向专业|专业)\s*[:：]\s*([^\n。；;]{2,80})/.exec(body);
  if (labeled) return labeled[1].trim().slice(0, 120);
  const match = /([\u4e00-\u9fa5、,，/]{2,40}(?:等相关专业|相关专业|类专业))/.exec(body);
  return match ? match[1].trim().slice(0, 120) : '';
}

const trimLocation = (value) => String(value || '')
  .split(/(?:投递|链接|网申|时间|岗位|薪资|待遇|https?:)/)[0]
  .replace(/[（(].*?[）)]/g, '')
  .replace(/[\s,，;；:：、]+$/, '')
  .trim().slice(0, 50);

export function findLocation(rawText) {
  const body = String(rawText || '');
  // 「工作地点」优先于「宣讲地点 / 活动地点」
  const work = /(?:工作地点|工作地|工作城市|工作地址|城市)\s*[:：]\s*([^\n；;]{2,60})/.exec(body);
  if (work) return trimLocation(work[1]);
  const venue = /(?:举办地点|宣讲地点|活动地点|地点|地址)\s*[:：]\s*([^\n；;]{2,60})/.exec(body);
  if (venue) return trimLocation(venue[1]);
  const cities = body.match(CITY_PATTERN);
  if (cities && cities.length) return [...new Set(cities)].slice(0, 4).join(' / ');
  return '';
}

/** 宣讲/笔试时间：只认前面带「宣讲 / 时间 / 举行 / 举办 / 定于 / 笔试 / 面试」等上下文的日期，避免抓到发布日期。 */
export function parseSessionTime(rawText, msgTime = '') {
  const body = String(rawText || '');
  const parsedBase = Date.parse(msgTime || '');
  const base = Number.isFinite(parsedBase) ? new Date(parsedBase) : new Date();
  const pattern = /(\d{1,2})月(\d{1,2})日(?:\s*[（(][^）)]{1,14}[）)])?\s*(?:(上午|下午|晚上|中午|傍晚)\s*)?(?:(\d{1,2})[:：](\d{2}))?/g;
  for (const match of body.matchAll(pattern)) {
    const before = body.slice(Math.max(0, match.index - 18), match.index);
    if (!/(?:宣讲|时间|日期|举行|举办|召开|开始|定于|将于|安排|见面会|招聘会|双选会|笔试|面试)/.test(before)) continue;
    const month = Number(match[1]);
    const day = Number(match[2]);
    if (month < 1 || month > 12 || day < 1 || day > 31) continue;
    let year = base.getFullYear();
    let stamp = Date.UTC(year, month - 1, day, 4, 0, 0);
    if (stamp < base.getTime() - 180 * 24 * 3600 * 1000) { year += 1; stamp = Date.UTC(year, month - 1, day, 4, 0, 0); }
    let hour = match[4] !== undefined ? Number(match[4]) : 12;
    let minute = match[5] !== undefined ? Number(match[5]) : 0;
    if (['下午', '晚上', '傍晚'].includes(match[3]) && hour < 12) hour += 12;
    if (hour > 23 || minute > 59) { hour = 12; minute = 0; }
    return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00+08:00`;
  }
  return '';
}

export function extractUrls(rawText, preferred = '') {
  const found = [];
  if (preferred) found.push(String(preferred));
  for (const match of String(rawText || '').matchAll(URL_RE)) found.push(match[0].replace(/[.,;:]+$/, ''));
  return [...new Set(found.filter(Boolean))];
}

function pickApplyUrl(urls) {
  if (!urls.length) return '';
  return urls.find((url) => /(job|zhaopin|recruit|campus|hr|career|apply|xiaozhao|talent|hire)/i.test(url)) || urls[0];
}

/** 单块文本 → 一个候选；非招聘或太短返回 null。 */
export function parseChunk(rawChunk, base = {}) {
  const chunk = String(rawChunk || '').replace(/\r\n?/g, '\n').trim();
  if (!chunk || chunk.length < 8) return null;
  const compact = chunk.replace(/[ \t]+/g, ' ');
  const hitBlack = BLACKLIST.some((word) => compact.includes(word));
  const hitStrong = STRONG_WORDS.some((word) => compact.includes(word));
  const hitWeak = WEAK_WORDS.some((word) => compact.includes(word));
  if (hitBlack && !hitStrong) return null;
  const company = findCompany(compact);
  const position = findPosition(compact);
  const urls = extractUrls(compact, base.url || '');
  const applyUrl = pickApplyUrl(urls);
  const infoSessionTime = parseSessionTime(compact, base.msg_time);
  const degree = findDegree(compact);
  const major = findMajor(compact);
  const location = findLocation(compact);
  const isRecruitment = hitStrong || (!!company && (!!position || !!applyUrl || hitWeak));
  if (!isRecruitment) return null;
  if (!company && !position && !applyUrl) return null;

  let score = 0.3;
  if (company) score += 0.22;
  if (position) score += 0.16;
  if (applyUrl) score += 0.1;
  if (infoSessionTime) score += 0.08;
  if (hitStrong) score += 0.1;
  if (location) score += 0.03;
  if (degree) score += 0.03;
  score = Math.min(0.95, Math.round(score * 100) / 100);

  const reasons = [];
  if (!company) reasons.push('没识别到公司名');
  if (!position) reasons.push('没识别到岗位');
  if (hitBlack) reasons.push('含广告/闲聊关键词');

  return {
    message_id: base.message_id || '',
    server_id: base.server_id || base.message_id || '',
    msg_time: base.msg_time || '',
    sender: base.sender || '',
    company,
    position,
    degree_min: degree || 'unlimited',
    major_requirement: major,
    location,
    info_session_time: infoSessionTime,
    apply_url: applyUrl,
    source_url: base.url || applyUrl || '',
    raw_snippet: compact.replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET),
    image_only: false,
    is_recruitment: true,
    confidence: score,
    reason: reasons.join('；'),
    direct: false,
    extras: { chunk_index: base.chunk_index ?? 0, render_type: base.renderType || 'text' },
  };
}

/**
 * 一条微信消息 → 若干招聘候选（拆条后可能多条）。
 * 返回 { message, candidates, skipped }；skipped 说明为什么没产出
 * （missing_id / filtered:<type> / type:<type> / blacklist / not_recruitment）。
 *
 * allowedTypes 默认使用内置招聘筛选（text/image/link/quote/chatHistory/file），
 * 红包、转账、系统消息、通话、位置、表情、视频、语音、其他类型在抽取前就被过滤。
 */
export function extractMessage(raw, { now = new Date(), allowedTypes = DEFAULT_WECHAT_MESSAGE_TYPES } = {}) {
  const message = normalizeMessage(raw);
  const base = { server_id: message.server_id, msg_time: message.msg_time, sender: message.sender, url: message.url };
  if (!message.server_id) return { message, candidates: [], skipped: 'missing_id' };
  const render = message.render_type;
  const allowed = normalizeMessageTypes(allowedTypes, DEFAULT_WECHAT_MESSAGE_TYPES);
  if (!isMessageTypeAllowed(render, allowed)) {
    return { message, candidates: [], skipped: `filtered:${render}` };
  }
  if (render === 'image') {
    return {
      message, skipped: null,
      candidates: [{
        ...base, message_id: message.server_id, company: '', position: '', degree_min: 'unlimited',
        major_requirement: '', location: '', info_session_time: '', apply_url: '', source_url: message.url || '',
        raw_snippet: `[图片] ${message.content || ''}`.trim().slice(0, MAX_SNIPPET),
        image_only: true, is_recruitment: true, confidence: 0.3,
        reason: '图片海报，OCR 后补抽取', direct: true,
        extras: { image_only: true, image_url: message.image_url || '', render_type: 'image' },
      }],
    };
  }
  if (!['text', 'link', 'quote', 'chatHistory', 'file'].includes(render)) {
    return { message, candidates: [], skipped: `type:${render}` };
  }
  const pieces = [];
  if (render === 'chatHistory' && Array.isArray(message.record_items) && message.record_items.length) {
    for (const item of message.record_items) {
      const content = [item.title, item.content, item.desc, item.summary].filter(Boolean).join('\n');
      if (content.trim()) pieces.push({ text: content, url: item.url || item.link || '' });
    }
  }
  if (!pieces.length) {
    const content = ['link', 'quote'].includes(render)
      ? [message.title, message.content, message.url].filter(Boolean).join('\n')
      : (render === 'file'
        ? [message.title, message.content].filter(Boolean).join('\n')
        : (message.content || message.title || ''));
    if (content) pieces.push({ text: content, url: message.url || '' });
  }
  const candidates = [];
  const seen = new Set();
  for (const piece of pieces) {
    const chunks = splitChunks(piece.text);
    chunks.forEach((chunk, chunkIndex) => {
      const candidate = parseChunk(chunk, { ...base, url: piece.url || base.url, renderType: render, chunk_index: chunkIndex });
      if (!candidate) return;
      const key = `${candidate.company}|${candidate.position}|${candidate.raw_snippet.slice(0, 48)}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push(candidate);
    });
  }
  candidates.forEach((candidate, index) => {
    candidate.message_id = candidates.length === 1 ? message.server_id : `${message.server_id}#${index}`;
    candidate.server_id = message.server_id;
  });
  if (!candidates.length) {
    const hitBlack = BLACKLIST.some((word) => (message.content || '').includes(word));
    return { message, candidates: [], skipped: hitBlack ? 'blacklist' : 'not_recruitment' };
  }
  return { message, candidates, skipped: null };
}

export const RULES = { BLACKLIST, STRONG_WORDS, WEAK_WORDS };