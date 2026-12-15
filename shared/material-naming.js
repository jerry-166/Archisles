/**
 * 面经文件名约定（默认）：`公司-岗位-轮次-用途.md`
 * 例：`蚂蚁集团-AI工程师-一面-问答.md`、`拼多多-算法-笔试-题目.md`
 *
 * 每个关联目录都可以在客户端配一个自己的正则，解析结果统一是 company / role / round / purpose 四段；
 * 不配置就用这里的默认约定。这里只做纯字符串解析与公司匹配，不碰文件系统。
 */

export const ROUNDS = ['一面', '二面', '三面', '四面', '终面', 'HR面', '笔试', '群面', '交叉面', 'AI面', '其他'];

// 逐段拆分的宽松写法：公司、岗位、轮次各占一段，最后一段（用途）允许再带连字符。
const SEGMENT_SPLIT = /^([^-—–－]+)[-—–－]([^-—–－]+)[-—–－]([^-—–－]+)[-—–－](.+)$/u;

/** 默认约定的正则源码：四个命名分组，目录里留空正则时用它。 */
export const DEFAULT_NAME_PATTERN = '^(?<company>[^-—–－]+)[-—–－](?<role>[^-—–－]+)[-—–－](?<round>[^-—–－]+)[-—–－](?<purpose>.+)$';

export const MATERIAL_NAME_REGEX = new RegExp(DEFAULT_NAME_PATTERN, 'u');

/** 给豆包提示词、博客脚本复用的严格正则源码（公司/岗位/轮次/用途四段）。 */
export const MATERIAL_NAME_PATTERN = `^([^-—–－]+)-([^-—–－]+)-(${ROUNDS.join('|')})-(.+)$`;

export function normalizeRound(value) {
  const text = String(value ?? '').normalize('NFKC').trim();
  if (!text) return null;
  const upper = text.toUpperCase();
  if (upper === 'HR面') return 'HR面';
  if (upper === 'AI面') return 'AI面';
  return ROUNDS.find((round) => round.toUpperCase() === upper) || null;
}

const filenameOf = (value) => String(value ?? '').split(/[\\/]/).pop().replace(/\.(md|txt)$/i, '').trim();

/** 解析文件名（可带扩展名）。不符合约定时返回 null，调用方回退到旧的前缀规则。 */
export function parseMaterialName(value) {
  const base = filenameOf(value);
  if (!base) return null;
  const match = SEGMENT_SPLIT.exec(base);
  if (!match) return null;
  const [, company, role, roundText, purpose] = match;
  const round = normalizeRound(roundText);
  if (!round) return null;
  const clean = (text) => text.trim();
  if (!clean(company) || !clean(role) || !clean(purpose)) return null;
  return { company: clean(company), role: clean(role), round, purpose: clean(purpose) };
}

/**
 * 把用户填的正则编译成解析函数。支持命名分组（company/role/round/purpose）
 * 或按顺序的四个捕获组；正则写错时抛出人话错误，由调用方拦在保存前。
 */
export function compileMaterialNamePattern(pattern) {
  const source = String(pattern ?? '').trim();
  if (!source) return null;
  let regex;
  try { regex = new RegExp(source, 'u'); }
  catch (error) { throw new Error(`文件名正则写错了：${error.message}`); }
  if (!/\(/.test(regex.source)) throw new Error('文件名正则至少要有一个捕获组，用来取公司名');
  return regex;
}

export function parseMaterialNameWith(value, regex) {
  const base = filenameOf(value);
  if (!base || !regex) return null;
  const match = regex.exec(base);
  if (!match) return null;
  const groups = match.groups || {};
  const pick = (name, index) => String(groups[name] ?? match[index] ?? '').trim();
  const company = pick('company', 1);
  const role = pick('role', 2);
  const roundText = pick('round', 3);
  const purpose = pick('purpose', 4);
  if (!company || !role || !roundText || !purpose) return null;
  return { company, role, round: normalizeRound(roundText) || roundText, purpose };
}

/** 目录级解析器：空正则走默认约定（严格轮次白名单），填了就按用户正则取四段。 */
export function createNameParser(pattern) {
  const regex = compileMaterialNamePattern(pattern);
  return regex ? (value) => parseMaterialNameWith(value, regex) : (value) => parseMaterialName(value);
}

const PUNCTUATION = /[\s\u3000·、，,。.．\-—–－_/\\|:：;；!！?？"'“”‘’*+~`^$&@#%+=<>{}()（）【】\[\]]/g;
const SUFFIXES = ['股份有限公司', '有限责任公司', '有限公司', '集团有限公司', '集团', '公司', '控股', '股份'];
const LEADING_ASCII = /^[a-z0-9]+/;
const TRAILING_ASCII = /[a-z0-9]+$/;
const GENERIC_KEYS = new Set(['公司', '集团', '科技', '信息', '技术', '股份', '控股', '银行', '中国']);

export function normalizeCompanyKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(PUNCTUATION, '');
}

/**
 * 公司名的可匹配写法：全名、括号前、括号内、去掉首尾英文缩写、去掉公司后缀。
 * 让「拼多多」对上「拼多多集团-PDD」、「GalaSports」对上「GALA SPORTS（望尘科技）」。
 */
export function companyKeyVariants(name) {
  const raw = String(name ?? '').normalize('NFKC').trim();
  if (!raw) return [];
  const keys = new Set();
  const add = (text) => {
    const key = normalizeCompanyKey(text);
    if (key.length >= 2 && !GENERIC_KEYS.has(key)) keys.add(key);
  };
  add(raw);
  add(raw.replace(/[（(【\[].*$/u, ''));
  for (const part of raw.matchAll(/[（(【\[]([^）)】\]]+)[）)】\]]/gu)) add(part[1]);
  // 去掉首尾英文缩写：DJI 大疆 → 大疆；拼多多集团PDD → 拼多多集团
  for (const key of [...keys]) {
    const head = key.replace(LEADING_ASCII, '');
    const tail = key.replace(TRAILING_ASCII, '');
    if (head !== key) add(head);
    if (tail !== key) add(tail);
  }
  // 去掉公司后缀，允许叠加（集团有限公司 → 集团 → 空）
  for (const key of [...keys]) {
    let current = key;
    for (let i = 0; i < 3; i += 1) {
      const suffix = SUFFIXES.map(normalizeCompanyKey).find((item) => current.length > item.length + 1 && current.endsWith(item));
      if (!suffix) break;
      current = current.slice(0, -suffix.length);
      add(current);
    }
  }
  return [...keys];
}

/**
 * 把文件名里的公司段对到公司档案，返回 { company, confidence, candidates }：
 * - exact：全名/括号别名/去后缀后唯一命中
 * - alias：命中用户维护的别名表
 * - partial：只有包含关系且唯一命中，可自动关联但需人工核对
 * - null：没命中，candidates 里是可能的公司
 */
export function createCompanyMatcher(companies = [], aliases = []) {
  const byId = new Map(companies.map((company) => [String(company.id), company]));
  const index = new Map();
  for (const company of companies) {
    for (const key of companyKeyVariants(company.name)) {
      if (!index.has(key)) index.set(key, new Set());
      index.get(key).add(String(company.id));
    }
  }
  const aliasIndex = new Map();
  for (const row of aliases) {
    const company = row.company || byId.get(String(row.companyId));
    if (!company) continue;
    const key = row.aliasKey || normalizeCompanyKey(row.alias);
    if (!key) continue;
    if (!aliasIndex.has(key)) aliasIndex.set(key, new Set());
    aliasIndex.get(key).add(String(company.id));
  }
  const collect = (ids) => [...ids].map((id) => byId.get(id)).filter(Boolean);
  const companyKeys = companies.map((company) => ({ company, keys: companyKeyVariants(company.name) }));

  return function match(parsedName) {
    const text = String(parsedName ?? '').trim();
    if (!text) return { company: null, confidence: null, candidates: [] };
    const keys = companyKeyVariants(text);
    const key = normalizeCompanyKey(text);

    const exact = new Set();
    for (const candidate of keys) for (const id of index.get(candidate) || []) exact.add(id);
    if (exact.size === 1) return { company: byId.get([...exact][0]), confidence: 'exact', candidates: [] };
    if (exact.size > 1) {
      // 「中国建设银行」可能同时命中总行与「中国建设银行（陕西省分行）」：
      // 先看谁的档案全名本身就等于文件名里的公司段，能唯一确定才认。
      const literal = [...exact].filter((id) => normalizeCompanyKey(byId.get(id)?.name) === key);
      if (literal.length === 1) return { company: byId.get(literal[0]), confidence: 'exact', candidates: [] };
      return { company: null, confidence: null, candidates: collect(literal.length ? literal : exact) };
    }

    const alias = new Set();
    for (const candidate of new Set([key, ...keys])) for (const id of aliasIndex.get(candidate) || []) alias.add(id);
    if (alias.size === 1) return { company: byId.get([...alias][0]), confidence: 'alias', candidates: [] };
    if (alias.size > 1) return { company: null, confidence: null, candidates: collect(alias) };

    const partial = new Set();
    if (key.length >= 2) {
      for (const entry of companyKeys) {
        if (entry.keys.some((item) => item === key ? false : (item.includes(key) || key.includes(item)))) {
          // 只用长度差有限的包含关系，避免「中国」这类短词把半个档案都捞出来
          const tight = entry.keys.some((item) => (item.includes(key) || key.includes(item)) && Math.abs(item.length - key.length) <= 6);
          if (tight) partial.add(String(entry.company.id));
        }
      }
    }
    if (partial.size === 1) {
      const company = byId.get([...partial][0]);
      return { company, confidence: 'partial', candidates: [] };
    }
    return { company: null, confidence: null, candidates: collect(partial) };
  };
}

/** 一次性匹配，便捷入口（内部会重建索引，批量场景请用 createCompanyMatcher）。 */
export function matchCompany(parsedName, companies, aliases = []) {
  return createCompanyMatcher(companies, aliases)(parsedName);
}
