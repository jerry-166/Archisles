import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { normalizeMailBody } from './mailBody.js';
import { createHash } from 'node:crypto';
import { recipientIdentities, readRecipientSchedule } from './mailAttachments.js';

export async function decodeImapMessage(raw, common = {}) {
  const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, maxHtmlLengthToParse: 2000000 });
  const attachments = parsed.attachments.filter((a) => a.contentDisposition !== 'inline').map((a, index) => ({
    id: createHash('sha256').update(a.content).digest('hex') + ':' + index, filename: String(a.filename || '未命名附件').slice(0, 200),
    content_type: a.contentType, size: a.size,
  }));
  const body = normalizeMailBody(parsed), identity = recipientIdentities(parsed, common.account, body.text);
  const facts = {}, evidence = [], warnings = [];
  for (const [index, a] of parsed.attachments.filter((a) => a.contentDisposition !== 'inline').entries()) {
    if (a.contentType !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') continue;
    const result = readRecipientSchedule(a.content, identity);
    warnings.push(...result.warnings);
    for (const [key, value] of Object.entries(result.facts)) {
      if (facts[key] && facts[key] !== value) { delete facts[key]; warnings.push('recipient_schedule_ambiguous'); }
      else facts[key] = value;
    }
    evidence.push(...result.evidence.map((e) => ({ ...e, attachment_id: attachments[index].id })));
  }
  if (warnings.includes('recipient_schedule_ambiguous')) { for (const key of Object.keys(facts)) delete facts[key]; evidence.length = 0; }
  return { ...common, sent_at: parsed.date && Number.isFinite(parsed.date.getTime()) ? parsed.date.toISOString() : null, sender: parsed.from?.value?.[0]?.address || common.sender, subject: parsed.subject || common.subject,
    ...body, sender_name: parsed.from?.value?.[0]?.name || '', rfc_message_id: parsed.messageId || null,
    in_reply_to: parsed.inReplyTo || null, references: parsed.references || [], attachments, attachment_facts: facts, attachment_evidence: evidence, attachment_warnings: [...new Set(warnings)],
    origin: parsed.headers.get('x-job-dashboard-origin') || null,
    urls: [...new Set((parsed.text || '').match(/https?:\/\/[^\s<>"）)]+/g) || [])].slice(0, 30) };
}

// 只读连接；不改已读标记，不下载超大附件，不在日志输出凭据或正文。
export function createImapSource(config) {
  const client = new ImapFlow({ host: config.host, port: config.port, secure: true,
    auth: { user: config.user, pass: config.pass }, logger: false,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
    maxLiteralSize: 8 * 1024 * 1024, maxResponseSize: 10 * 1024 * 1024,
    clientInfo: { name: 'job-dashboard' } });
  client.on('error', () => {}); // 具体操作的 Promise 会返回错误，由任务状态负责展示。
  let lock;
  const metadataByUid = new Map();
  return {
    async open() { await client.connect(); lock = await client.getMailboxLock(config.folder || 'INBOX', { readOnly: true }); },
    async list({ anchor, since }) {
      const query = { before: new Date(Date.parse(anchor) + 86400000) };
      if (since) query.since = new Date(Date.parse(since) - 86400000); // IMAP 日期只精确到天，读取后再裁剪。
      const ids = await client.search(query, { uid: true });
      const messages = [];
      // 这里只读取信封元数据以严格选择范围，正文仅为选中的 N 封下载。
      if (ids?.length) for await (const item of client.fetch(ids.join(','), { uid: true, internalDate: true, size: true, envelope: true }, { uid: true })) {
        metadataByUid.set(item.uid, item);
        messages.push({ uid: item.uid, received_at: item.internalDate.toISOString() });
      }
      return { messages, uid_validity: String(client.mailbox.uidValidity), folder: client.mailbox.path };
    },
    async read(uid) {
      const metadata = metadataByUid.get(uid) || await client.fetchOne(String(uid), { uid: true, internalDate: true, size: true, envelope: true }, { uid: true });
      if (!metadata) throw new Error('message_missing');
      const common = { source: 'imap', source_id: `${config.folder || 'INBOX'}:${client.mailbox.uidValidity}:${uid}`,
        received_at: metadata.internalDate.toISOString(), sender: metadata.envelope?.from?.[0]?.address || '', subject: metadata.envelope?.subject || '' };
      if (metadata.size > 5 * 1024 * 1024) return { ...common, text: '', read_error: '邮件超过 5MB，请在邮箱查看并手动补充字段' };
      const fetched = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!fetched?.source) throw new Error('message_missing');
      return decodeImapMessage(fetched.source, { ...common, account: config.user });
    },
    abort() { client.close(); },
    async close() { lock?.release(); if (client.usable) await client.logout().catch(() => client.close()); else client.close(); },
  };
}
