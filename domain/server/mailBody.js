import { convert } from 'html-to-text';

export function normalizeMailBody({ text = '', html = '' } = {}) {
  const plain = String(text || '').replace(/\r\n/g, '\n');
  const plainHasMarkup = (plain.match(/<(?:p|div|br|html|body|table)\b/gi) || []).length >= 3 && /&nbsp;|style=|<\/(?:html|p|div)>/i.test(plain);
  const htmlInPlain = !html && plainHasMarkup;
  const rich = html || plainHasMarkup ? convert(html || plain, { wordwrap: false, selectors: [{ selector: 'img', format: 'skip' }] }) : '';
  const score = (s) => (s.match(/公司|职位|岗位|面试日期|面试时间|截止|预约|20\d\d[年-]/g) || []).length;
  const useHtml = plainHasMarkup || rich.length > plain.length + 50 && (plain.trim().length < 100 || score(rich) > score(plain));
  return { text: useHtml ? rich : plain, body_origin: htmlInPlain ? 'html-in-plain' : useHtml ? 'html' : 'plain' };
}

export function currentMailText(text) {
  // 横线也用于署名；只有引用标记/信封头才切断，不能抹掉署名中的雇主。
  return String(text || '').replace(/\r\n/g, '\n').split(/\n\s*(?:>\s*)?(?:[-_]{2,}\s*)?(?:On .+wrote:|原始邮件|Original Message|发件人\s*[:：]|From\s*:)/i)[0];
}

// 邮件转纯文本时的成对强调标记不是事实；链接保持原字节供来源关联。
export function mailFactsText(text) {
  return currentMailText(text).replace(/(\*{1,3})([^*\n]+)\1/g, (whole, marker, value) => /https?:\/\//i.test(value) ? whole : value)
    .replace(/【(公司(?:名称)?|企业(?:名称)?|职位(?:名称)?|岗位(?:名称)?|结果|(?:面试|笔试|考试|测评)(?:时间|开始时间|结束时间)|作答时间)】\s*[:：]?\s*/g, '$1：');
}
