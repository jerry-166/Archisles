import { getDomain } from 'tldts';
import { emailAddress, normalizeName } from './mailExtractor.js';

const shared = /^(?:qq\.com|foxmail\.com|163\.com|126\.com|gmail\.com|outlook\.com|hotmail\.com|mokahr\.(?:com|co)|zhaopin\.com|liepin\.com|sendcloud\.(?:net|org)|sendgrid\.net|mailgun\.org|nowcoder\.(?:com|net)|ibeisen\.com|beisen\.com|feishu\.(?:cn|com)|larkoffice\.com|myworkdayjobs\.com|recruitee\.com)$/i;
export function companyDomains(message) {
  const domains = new Set();
  const add = (address) => { const domain = getDomain(emailAddress(address).split('@')[1] || ''); if (domain && !shared.test(domain)) domains.add(domain); };
  add(message.sender);
  for (const match of String(message.text || '').matchAll(/(?:联系邮箱|招聘邮箱|联系邮件)\s*[:：]\s*([^\s<>]+@[^\s<>]+)/gi)) add(match[1]);
  return [...domains];
}
export function sameBrandCandidate(a, b) {
  const x = normalizeName(a), y = normalizeName(b);
  if (!x || !y || !(x.startsWith(y) || y.startsWith(x))) return false;
  if (x !== y && /公司|集团/.test(a) && /公司|集团/.test(b)) return false;
  return true;
}

const legalSuffix = /(?:有限责任公司|股份有限公司|有限公司|公司)$/;
export function sameCompanySpelling(a, b) {
  const x = normalizeName(a), y = normalizeName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const xLegal = legalSuffix.test(x), yLegal = legalSuffix.test(y);
  if (xLegal === yLegal) return false; // 不抹掉两个明确法人之间的区别。
  return xLegal ? x.replace(legalSuffix, '') === y : y.replace(legalSuffix, '') === x;
}

export function canonicalCompanySpelling(name, names) {
  const legal = [...new Map(names.filter((n) => legalSuffix.test(normalizeName(n)) && sameCompanySpelling(n, name)).map((n) => [normalizeName(n), n])).values()];
  return legal.length === 1 ? legal[0] : name;
}
