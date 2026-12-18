/**
 * 微信群消息类型与内置筛选规则。
 *
 * 类型轴心对齐 WeChatDataAnalysis 的聊天记录导出面板（frontend/composables/chat/useChatExport.js）：
 *   text 文本、image 图片、emoji 表情、video 视频、voice 语音、location 位置、
 *   chatHistory 合并转发聊天记录、transfer 转账、redPacket 红包、file 文件、
 *   link 链接、quote 引用、system 系统消息、voip 通话（另加 other 兜底未识别类型）。
 *
 * 招聘场景默认只保留对求职有用的消息类型（文本、图片海报、链接、引用、合并转发、文件），
 * 红包、转账、系统提示、通话、位置、表情、视频、语音、未识别类型默认视为无关噪音，
 * 同步抽取前直接过滤；聊天记录弹窗可切换类型查看原始消息，但不会把噪音送进规则抽取。
 */

export const WECHAT_MESSAGE_TYPES = [
  { value: 'text', label: '文本', defaultIncluded: true },
  { value: 'image', label: '图片', defaultIncluded: true },
  { value: 'link', label: '链接', defaultIncluded: true },
  { value: 'quote', label: '引用', defaultIncluded: true },
  { value: 'chatHistory', label: '聊天记录', defaultIncluded: true },
  { value: 'file', label: '文件', defaultIncluded: true },
  { value: 'emoji', label: '表情', defaultIncluded: false },
  { value: 'video', label: '视频', defaultIncluded: false },
  { value: 'voice', label: '语音', defaultIncluded: false },
  { value: 'location', label: '位置', defaultIncluded: false },
  { value: 'transfer', label: '转账', defaultIncluded: false },
  { value: 'redPacket', label: '红包', defaultIncluded: false },
  { value: 'system', label: '系统', defaultIncluded: false },
  { value: 'voip', label: '通话', defaultIncluded: false },
  { value: 'other', label: '其他', defaultIncluded: false },
];

export const WECHAT_MESSAGE_TYPE_VALUES = WECHAT_MESSAGE_TYPES.map((item) => item.value);

/** 内置默认筛选：只保留招聘相关类型，过滤红包/转账/系统/通话/位置/表情/视频/语音等。 */
export const DEFAULT_WECHAT_MESSAGE_TYPES = WECHAT_MESSAGE_TYPES
  .filter((item) => item.defaultIncluded)
  .map((item) => item.value);

const TYPE_ALIASES = new Map([
  ['text', 'text'],
  ['image', 'image'],
  ['emoji', 'emoji'],
  ['video', 'video'],
  ['voice', 'voice'],
  ['location', 'location'],
  ['chathistory', 'chatHistory'],
  ['chat_history', 'chatHistory'],
  ['chat-history', 'chatHistory'],
  ['record', 'chatHistory'],
  ['forward', 'chatHistory'],
  ['transfer', 'transfer'],
  ['redpacket', 'redPacket'],
  ['red_packet', 'redPacket'],
  ['red-packet', 'redPacket'],
  ['redenvelope', 'redPacket'],
  ['red_envelope', 'redPacket'],
  ['file', 'file'],
  ['link', 'link'],
  ['article', 'link'],
  ['quote', 'quote'],
  ['system', 'system'],
  ['voip', 'voip'],
  ['other', 'other'],
]);

/** 把 WDA / 本地直连 / 历史版本里的各种写法归一成统一类型名。 */
export function normalizeRenderType(value, fallback = 'other') {
  const key = String(value ?? '').trim().toLowerCase();
  if (!key) return fallback;
  return TYPE_ALIASES.get(key) || 'other';
}

/**
 * 规范化允许的类型数组。
 * - list 不是数组：返回 fallback；
 * - list 是数组：只保留合法类型并去重（允许空数组表示全部不显示/不提取）。
 */
export function normalizeMessageTypes(list, fallback = DEFAULT_WECHAT_MESSAGE_TYPES) {
  if (!Array.isArray(list)) return [...fallback];
  const out = [];
  for (const item of list) {
    const type = normalizeRenderType(item, '');
    if (type && !out.includes(type)) out.push(type);
  }
  return out;
}

export function isMessageTypeAllowed(renderType, allowed = DEFAULT_WECHAT_MESSAGE_TYPES) {
  const type = normalizeRenderType(renderType, 'other');
  const set = Array.isArray(allowed) ? allowed : DEFAULT_WECHAT_MESSAGE_TYPES;
  return set.includes(type);
}

export function messageTypeLabel(value) {
  const type = normalizeRenderType(value, 'other');
  return WECHAT_MESSAGE_TYPES.find((item) => item.value === type)?.label || '其他';
}