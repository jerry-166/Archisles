import { unzipSync, strFromU8 } from 'fflate';
import { XMLParser } from 'fast-xml-parser';

const xml = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false, processEntities: false,
  isArray: (name) => ['row', 'c', 'si', 'r'].includes(name) });
const list = (v) => Array.isArray(v) ? v : v == null ? [] : [v];
const text = (v) => typeof v === 'string' ? v : Array.isArray(v) ? v.map(text).join('') : v && typeof v === 'object' ? text(v.t ?? v.r ?? v['#text'] ?? '') : '';
const clean = (v) => String(v || '').normalize('NFKC').replace(/\s+/g, '');

function readXml(bytes) {
  const source = strFromU8(bytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('xlsx_external_entities_rejected');
  return xml.parse(source);
}

export function recipientIdentities(parsed, account, body) {
  const names = new Set((parsed.to?.value || []).filter((p) => p.address?.toLowerCase() === account?.toLowerCase())
    .map((p) => p.name?.trim()).filter((v) => v && v.length <= 60 && !v.includes('@')));
  const salutation = String(body || '').slice(0, 400).match(/(?:^|\n)\s*(?:Dear\s+)?([\u3400-\u9fff]{2,5}?)\s*(?:同学|考生|先生|女士|[，,:：]\s*(?:您好|你好)|您好)/i)?.[1];
  if (salutation) names.add(salutation);
  return { account: String(account || '').toLowerCase(), names: [...names] };
}

function isRecipient(value, identity) {
  const v = clean(value);
  const emails = String(value || '').toLowerCase().match(/[^\s<>"',;]+@[^\s<>"',;]+/g) || [];
  return !!identity.account && emails.includes(identity.account) || identity.names.some((n) => {
    const name = clean(n);
    return v === name || v.startsWith(name) && /^\d{5,}[xX]?$/.test(v.slice(name.length));
  });
}

function timeValue(value) {
  if (/^0\.\d+$/.test(value)) {
    const seconds = Math.round(Number(value) * 86400);
    if (seconds < 0 || seconds >= 86400) return null;
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
  }
  return String(value || '').match(/(?:^|\s)(\d{1,2})[:：](\d{2})(?::(\d{2}))?(?:\s|$)/)?.[0]?.trim() || null;
}

// 只读内存中的标准 XLSX；不落盘、不执行公式、不读取外部链接，不靠文件名猜本人。
export function readRecipientSchedule(content, identity) {
  if (!identity.account && !identity.names.length) return { facts: {}, evidence: [], warnings: ['recipient_identity_missing'] };
  try {
    if (content.length > 2 * 1024 * 1024) throw new Error('xlsx_over_budget');
    let total = 0, entries = 0;
    const files = unzipSync(content, { filter: (file) => {
      entries++; if (entries > 256) throw new Error('xlsx_over_budget');
      if (!/^xl\/(?:sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(file.name)) return false;
      total += file.originalSize;
      if (file.originalSize > 4 * 1024 * 1024 || total > 8 * 1024 * 1024) throw new Error('xlsx_over_budget');
      return true;
    } });
    const shared = files['xl/sharedStrings.xml'] ? list(readXml(files['xl/sharedStrings.xml']).sst?.si).map(text) : [];
    const matches = [];
    for (const [name, bytes] of Object.entries(files)) {
      if (!/^xl\/worksheets\//.test(name)) continue;
      const data = list(readXml(bytes).worksheet?.sheetData?.row);
      if (data.length > 5000) throw new Error('xlsx_over_budget');
      let cells = 0;
      const rows = data.map((row) => list(row.c).map((c) => {
        if (++cells > 20000) throw new Error('xlsx_over_budget');
        const value = c['@_t'] === 's' ? shared[Number(c.v)] : c['@_t'] === 'inlineStr' ? text(c.is) : c.f ? '' : String(c.v || '');
        return { cell: c['@_r'], col: String(c['@_r'] || '').match(/^[A-Z]+/)?.[0], value: value || '' };
      }));
      for (let index = 0; index < rows.length; index++) {
        if (!rows[index].some((c) => isRecipient(c.value, identity))) continue;
        const facts = {}, evidence = [];
        for (const c of rows[index]) {
          let header = '';
          for (let i = index - 1; i >= Math.max(0, index - 10); i--) {
            const value = rows[i].find((h) => h.col === c.col)?.value;
            if (value && /面试时间|签到时间/.test(value)) { header = value; break; }
          }
          const time = header && timeValue(c.value);
          if (!time) continue;
          const field = /签到/.test(header) ? 'check_in_time' : 'interview_time';
          if (facts[field] && facts[field] !== time) throw new Error('recipient_schedule_ambiguous');
          facts[field] = time; evidence.push({ field, value: time, sheet: name, cell: c.cell });
        }
        if (evidence.length) matches.push({ facts, evidence });
      }
    }
    if (matches.length > 1) return { facts: {}, evidence: [], warnings: ['recipient_schedule_ambiguous'] };
    return matches[0] ? { ...matches[0], warnings: [] } : { facts: {}, evidence: [], warnings: ['recipient_schedule_not_found'] };
  } catch (e) {
    return { facts: {}, evidence: [], warnings: [e.message === 'xlsx_over_budget' ? 'xlsx_over_budget' : 'xlsx_unreadable_or_unsafe'] };
  }
}
