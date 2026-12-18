import { reviewMail } from '../../shared/mail-review.js';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import nodemailer from 'nodemailer';
import { createSqliteState } from '../../shared/sqlite-state.js';
import { createMailStore } from '../../domain/server/mailStore.js';
import { createImapSource, decodeImapMessage } from '../../domain/server/imapSource.js';
import { extractMail, emailAddress, setCompanyIdentityConfig } from '../../domain/server/mailExtractor.js';
import { hydrateEvent, hydrateEvents } from '../../domain/server/mailEventFacts.js';
import { sharedMemberIds, syncSharedSessions } from '../../domain/server/mailShared.js';
import { createReminderAudit } from '../../domain/server/reminderAudit.js';
import { reminderContent } from '../../domain/server/reminderContent.js';
import { initializeSchema } from './schema.js';
import { createSync } from './sync.js';
import { readMailHistory } from './history.js';

const types = ['interview', 'written_test', 'assessment', 'offer'];
const statuses = ['pending', 'processed', 'completed', 'declined', 'expired'];
const hash = (value) => createHash('sha256').update(value).digest('hex');
const safeSettings = ({ pass, ...settings }) => ({ ...settings, auth_set: !!pass });
export async function createPlugin(ctx) {
  const clock = ctx.services.clock || (() => new Date().toISOString());
  await ctx.initialize({ version: 1, database: null, facts: [], settings: { host: 'imap.qq.com', port: 993, folder: 'INBOX', user: '', pass: '', excludeSelf: true, autoSync: false, syncMinutes: 15 }, smtp: { host: 'smtp.qq.com', port: 465, user: '', pass: '', to: '', enabled: false } });
  let sql, audit, model, stopped = false, delivery = null;
  let nextAutoSyncAt = 0;
  const autoSyncMinutes = (settings = ctx.read().settings) => [5, 15, 30, 60, 120].includes(Number(settings.syncMinutes)) ? Number(settings.syncMinutes) : 15;
  let emailTest = { state: 'idle' }, reminderCheck = { state: 'idle' }, historyRevision = 0;
  if (ctx.read().version !== 1) throw new Error('邮件数据版本不受支持，请使用兼容客户端');
  const outbox = [];
  const getSettings = () => { const data = ctx.read().settings; return { ...data, pass: data.pass ? ctx.services.secrets?.decrypt(data.pass) : '' }; };
  const sendSMTP = async (content, identity, test = false) => {
    const settings = ctx.read().smtp;
    if (!settings.user || !settings.pass || !settings.to || !test && !settings.enabled) return { ok: false, reason: 'smtp_not_configured' };
    // 必须先落盘 sending 台账，再发生外部副作用。
    const browserNotifications = [...outbox];
    await sql.checkpoint((_state, effects) => notifyBrowser(effects, browserNotifications));
    outbox.splice(0, browserNotifications.length);
    const pass = ctx.services.secrets?.decrypt(settings.pass); if (!pass) throw new Error('授权码无法解密，请重新配置');
    const message = { from: settings.user, to: settings.to, ...content, messageId: identity.messageId, headers: { 'X-Job-Dashboard-Origin': identity.token } };
    try {
      if (ctx.services.sendEmail) return await ctx.services.sendEmail(message, { ...settings, pass });
      const transport = nodemailer.createTransport({ host: settings.host, port: settings.port, secure: settings.port === 465, auth: { user: settings.user, pass }, logger: false, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000 });
      try { const result = await transport.sendMail(message); return { ok: result.accepted?.length > 0, messageId: result.messageId }; } finally { transport.close(); }
    } catch { throw new Error('发送失败，请检查网络与 SMTP 配置'); }
  };
  const makeAudit = (db) => createReminderAudit({ db, clock, emailEnabled: () => ctx.read().smtp.enabled, sendEmail: (event, identity) => sendSMTP(reminderContent(event), identity), broadcast: ({ payload }) => outbox.push(payload) });
  sql = await createSqliteState(ctx, (db) => { initializeSchema(db); const mail = createMailStore({ db, clock }); makeAudit(db); return mail; });
  const { db, service: mail } = sql;
  // 公司身份组与雇主域名要和 web 端同口径：主库 data/dashboard.db 里用户配置的那一份优先，
  // 读不到时沿用抽取层内置默认值。这里只改抽取层的运行配置，不往插件自己的库建表，
  // 否则重启恢复时会因为出现初始化之外的表而被判为「未知表」。
  const refreshIdentity = async () => {
    const external = await ctx.services.identityConfig?.();
    if (external?.groups?.length) setCompanyIdentityConfig(external);
  };
  await refreshIdentity();
  audit = makeAudit(db); // 在恢复之后将上次发送中标为未知，绝不自动重放。
  db.prepare("UPDATE mail_sync_jobs SET state='interrupted',error='客户端上次退出时读取未结束，可重新读取，已保存内容会去重' WHERE state IN ('running','cancelling')").run();
  db.prepare("UPDATE outbound_messages SET state='unknown' WHERE state='sending'").run();
  function refreshModel() {
    const workflow = mail.state();
    const recordsByMail = new Map();
    for (const record of db.prepare(`SELECT r.message_id,r.record_key,r.state FROM mail_records r
      JOIN mail_messages m ON m.id=r.message_id WHERE m.state='pending'`).all()) {
      if (!recordsByMail.has(record.message_id)) recordsByMail.set(record.message_id, new Map());
      recordsByMail.get(record.message_id).set(record.record_key, record.state);
    }
    const pending = workflow.pending.map((row) => {
      const records = recordsByMail.get(row.id);
      const candidates = row.candidate.records || [row.candidate];
      return { ...row, pending_candidates: candidates.filter((candidate) => {
        const status = records?.get(candidate.record_key);
        return status === undefined || status === 'pending';
      }) };
    }).sort((left, right) => right.received_at.localeCompare(left.received_at) || right.id.localeCompare(left.id));
    return { ...workflow, pending, companies: db.prepare('SELECT * FROM companies ORDER BY name').all(),
      events: hydrateEvents(db, db.prepare('SELECT * FROM events').all()),
      jobs: db.prepare('SELECT * FROM mail_sync_jobs ORDER BY created_at DESC,rowid DESC LIMIT 20').all(), rules: db.prepare('SELECT * FROM reminder_rules ORDER BY event_type,offset_minutes DESC').all(), audit: audit.state(),
      cursors: db.prepare('SELECT * FROM mail_incremental').all() };
  }
  function updateFacts(state, historical, view) {
    state.facts ||= [];
    const when = (value) => Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.parse(clock()) ? new Date(value).toISOString() : clock();
    for (const event of view.events) {
      const interview = view.interviews.find((i) => i.event_id === event.id);
      const stage = interview?.round_confirmed ? interview.effective_kind === 'hr' ? 'hr' : interview.effective_ordinal === 1 ? 'first' : interview.effective_ordinal === 2 ? 'second' : 'other' : '';
      const detail = { title: event.company, eventId: event.id, stage };
      const put = (type, at, subject = String(event.id), endAt) => {
        const id = `${type}:${event.id}`;
        const existing = state.facts.find((fact) => fact.id === id);
        if (existing) { existing.data = detail; return; }
        state.facts.push({ id, type, subject, at: when(at), endAt, data: detail, historical: historical || when(at).slice(0, 10) !== clock().slice(0, 10) });
      };
      if (event.event_type === 'offer') put('offer.received', event.created_at);
      if (event.event_type === 'interview' && event.status === 'completed') put('interview.completed', event.start_time || event.updated_at);
      if (['completed', 'processed'].includes(event.status) && event.start_time && Date.parse(event.start_time) <= Date.parse(clock())) put('activity', event.start_time, `event:${event.id}`, when(event.end_time || event.start_time));
    }
  }
  function notifyBrowser(effects, rows) {
    for (const event of rows) effects.notify(`${event.company} · 求职提醒`, `${event.position || '岗位未注明'} · ${event.action_at || event.start_time || '请核对日程'}`, { pageId: 'calendar', recordId: String(event.id) });
  }
  function write(operation, { historical = false, skipIfUnchanged = false } = {}) {
    let staged;
    return sql.write(async () => { const result = await operation(); if (!skipIfUnchanged) audit.reconcile(); staged = refreshModel(); return result; }, (state, effects, result) => {
      if (result?.deletedMessages?.length) state.removedEvents = [...new Set([...(state.removedEvents || []), ...result.deletedMessages])];
      updateFacts(state, historical, staged);
      notifyBrowser(effects, outbox.splice(0));
      effects.emit('mail.changed', { historical });
    }, { skipIfUnchanged }).then((result) => {
      model = staged;
      if (!skipIfUnchanged) historyRevision++;
      return result;
    }).catch((error) => { outbox.length = 0; model = refreshModel(); throw error; });
  }
  const ingest = {
    async prepare(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('邮件记录应为对象');
      const message = { ...raw, source: raw.source || 'json', source_id: String(raw.source_id || raw.message_id || hash(JSON.stringify(raw))), text: String(raw.text ?? raw.body ?? raw.raw_snippet ?? '').slice(0, 200000) };
      if (!Number.isFinite(Date.parse(message.received_at))) message.received_at = raw.extracted_at || clock();
      let candidate;
      if (ctx.services.mailAdapter) { try { candidate = await ctx.services.mailAdapter(structuredClone(message)); } catch { throw new Error('邮件结果适配失败，请核对适配器'); } }
      // 保留旧版结构化 JSON 导入，与原文邮件自动解析分开。
      if (!candidate && raw.company && types.includes(raw.event_type)) candidate = { ...extractMail(message), relevant: true, company: String(raw.company), position: raw.position || null, positions: raw.position ? [String(raw.position)] : [], event_type: raw.event_type, action: 'schedule', starts_at: raw.start_time || null, ends_at: raw.end_time || null, ambiguous: false };
      return { message, candidate };
    },
    commit({ message, candidate }, account, historical, excludeSelf = true) {
      return mail.ingest(message, { account, historical, excludeSelf, candidate: audit.isOutbound(message.rfc_message_id) ? { relevant: false, system_outbound: true } : candidate });
    },
  };
  const sync = createSync({ db, write: (fn) => write(fn, { historical: true }), getSettings, sourceFactory: ctx.services.mailSourceFactory || createImapSource, ingest, clock, log: ctx.log });
  const eventRow = (id) => { const row = hydrateEvent(db, db.prepare('SELECT * FROM events WHERE id=?').get(Number(id))); if (!row) throw new Error('求职事件不存在'); return row; };
  const scoped = (input) => { eventRow(input.id); if (input.scope && !['event', 'session'].includes(input.scope)) throw new Error('操作范围无效'); return input.scope === 'session' ? sharedMemberIds(db, Number(input.id)) : [Number(input.id)]; };
  function deliver(operation, onSuccess, onFailure) {
    if (delivery) throw new Error('已有提醒投递正在处理');
    delivery = write(operation).then(onSuccess).catch(() => {
      onFailure?.();
      ctx.log('提醒结果保存失败，请在提醒审计中核对，未知结果不会自动重发');
    }).finally(() => { delivery = null; ctx.invalidate(); });
    return { started: true };
  }
  const validateSettings = (input, smtp) => {
    const allowed = smtp ? ['host', 'port', 'user', 'pass', 'to', 'enabled'] : ['host', 'port', 'user', 'pass', 'folder', 'excludeSelf', 'autoSync', 'syncMinutes'];
    const patch = {};
    for (const [key, value] of Object.entries(input)) {
      if (!allowed.includes(key)) throw new Error('未知邮箱配置字段');
      if (key === 'pass') { if (value) { if (typeof value !== 'string' || value.length > 4096 || !ctx.services.secrets) throw new Error('授权码格式无效或系统加密不可用'); patch.pass = ctx.services.secrets.encrypt(value); } continue; }
      if (['autoSync', 'excludeSelf', 'enabled'].includes(key)) { if (typeof value !== 'boolean') throw new Error('开关必须为布尔值'); }
      else if (key === 'syncMinutes') { if (!Number.isInteger(value) || ![5, 15, 30, 60, 120].includes(value)) throw new Error('读取频率只支持 5、15、30、60 或 120 分钟'); }
      else if (key === 'port') { if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('邮箱端口无效'); }
      else { if (typeof value !== 'string' || !value.trim() || value.length > 500 || /[\r\n]/.test(value)) throw new Error('邮箱服务器、账号或目录配置无效'); if (['user', 'to'].includes(key) && emailAddress(value) !== value.toLowerCase()) throw new Error('请填写单个有效邮箱地址'); }
      patch[key] = typeof value === 'string' ? value.trim() : value;
    }
    return patch;
  };
  const commands = {
    'mail.settings': (input) => {
      const patch = validateSettings(input, false);
      const result = ctx.mutate((state) => { Object.assign(state.settings, patch); });
      if (patch.syncMinutes !== undefined || patch.autoSync === true) nextAutoSyncAt = Date.now() + autoSyncMinutes() * 60000;
      return result;
    },
    'smtp.settings': (input) => { const patch = validateSettings(input, true); return ctx.mutate((state) => { Object.assign(state.smtp, patch); }); },
    'mail.history': (input) => readMailHistory(db, input),
    async 'mail.import'(input) {
      await refreshIdentity(); // 主库里的身份组可能刚在 web 端改过，导入前重新对齐
      const account = emailAddress(input.account || ctx.read().settings.user || 'local-import@offline.invalid');
      if (!account) throw new Error('请填写导入所属邮箱账号');
      let records = input.records;
      if (records === undefined) {
        const file = input.path || await ctx.services.pickFile?.(['json', 'eml']); if (!file) return { cancelled: true };
        if ((await stat(file)).size > 10 * 1024 * 1024) throw new Error('导入文件超过 10MB，请拆分文件');
        const bytes = await readFile(file);
        if (path.extname(file).toLowerCase() === '.eml') records = [await decodeImapMessage(bytes, { source: 'eml', source_id: hash(bytes), account, received_at: input.received_at || clock() })];
        else if (path.extname(file).toLowerCase() === '.json') { const value = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); records = Array.isArray(value) ? value : value.messages || value.events; }
        else throw new Error('仅支持 JSON 或 EML 文件');
      }
      if (!Array.isArray(records) || records.length > 2000) throw new Error('每次导入不超过 2000 封邮件的数组');
      const prepared = await Promise.all(records.map(ingest.prepare));
      return write(() => prepared.map((message) => ingest.commit(message, account, true, ctx.read().settings.excludeSelf)), { historical: true });
    },
    'mail.message'(input) { const row = mail.message(String(input.id)); if (!row) throw new Error('邮件不存在'); return { ...row, candidate: JSON.parse(row.candidate), envelope: JSON.parse(row.envelope || '{}') }; },
    'mail.resolve': (input) => write(() => {
      const id = String(input.id), patch = input.patch || {};
      if (input.pending_only) {
        const message = db.prepare('SELECT state FROM mail_messages WHERE id=?').get(id);
        const record = patch.record_key && db.prepare('SELECT state FROM mail_records WHERE message_id=? AND record_key=?').get(id, patch.record_key);
        if (message?.state !== 'pending' || record && record.state !== 'pending') {
          throw new Error('这项安排已经处理，请返回列表查看最新结果。');
        }
      }
      return reviewMail(db, mail, id, patch, input.acceptMissingPosition === true);
    }, { historical: true }),
    'mail.alias': (input) => write(() => mail.alias(input), { historical: true }),
    'mail.round': (input) => write(() => mail.confirmRound(Number(input.id), input)),
    'mail.sync': async (input) => { await refreshIdentity(); return sync.start(input); },
    'mail.cancel': (input) => sync.cancel(input.id),
    'mail.company': (input) => write(() => {
      const company = db.prepare('SELECT * FROM companies WHERE id=?').get(Number(input.id)); if (!company) throw new Error('公司不存在');
      const notes = input.notes ?? company.notes ?? '', status = input.status ?? company.status;
      if (typeof notes !== 'string' || notes.length > 5000 || !['applying', 'interviewing', 'offered', 'rejected', 'closed'].includes(status)) throw new Error('公司状态或备注无效');
      db.prepare('UPDATE companies SET notes=?,status=? WHERE id=?').run(notes, status, company.id);
    }),
    'event.status': (input) => write(() => {
      if (!statuses.includes(input.status)) throw new Error('事件状态无效');
      for (const id of scoped(input)) { const event = eventRow(id); if (id !== Number(input.id) && event.status === 'declined' && input.status !== 'declined') continue; db.prepare('UPDATE events SET status=?,user_overridden=1,updated_at=? WHERE id=?').run(input.status, clock(), id); }
      syncSharedSessions(db);
    }),
    'event.time': (input) => write(() => {
      const existing = eventRow(input.id), keys = ['start_time', 'end_time', 'check_in_at', 'check_in_closes_at'];
      const patch = Object.fromEntries(keys.filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]]));
      if (!Object.keys(patch).length || Object.values(patch).some((value) => value !== null && (typeof value !== 'string' || !Number.isFinite(Date.parse(value))))) throw new Error('时间字段无效');
      const next = { ...existing, ...patch };
      if (next.start_time && next.end_time && Date.parse(next.end_time) < Date.parse(next.start_time) || next.check_in_at && next.check_in_closes_at && Date.parse(next.check_in_closes_at) < Date.parse(next.check_in_at)) throw new Error('结束时间不能早于对应开始时间');
      for (const id of scoped(input)) { db.prepare('UPDATE events SET start_time=?,end_time=?,time_overridden=1,time_verified=1,updated_at=? WHERE id=?').run(next.start_time || null, next.end_time || null, clock(), id); db.prepare('INSERT INTO mail_event_details(event_id,check_in_at,check_in_closes_at) VALUES(?,?,?) ON CONFLICT(event_id) DO UPDATE SET check_in_at=excluded.check_in_at,check_in_closes_at=excluded.check_in_closes_at').run(id, next.check_in_at || null, next.check_in_closes_at || null); }
      syncSharedSessions(db);
    }),
    'event.verify': (input) => write(() => { if (typeof input.verified !== 'boolean') throw new Error('确认开关无效'); for (const id of scoped(input)) db.prepare('UPDATE events SET time_verified=?,updated_at=? WHERE id=?').run(Number(input.verified), clock(), id); }),
    'event.delete': (input) => write(() => {
      const ids = scoped(input);
      const sources = new Set(ids.flatMap((id) => db.prepare('SELECT message_id FROM mail_links WHERE event_id=?').all(id).map((row) => row.message_id)));
      const links = ids.flatMap((id) => db.prepare('SELECT * FROM mail_record_events WHERE event_id=?').all(id));
      for (const link of links) db.prepare("INSERT OR REPLACE INTO mail_record_suppressions VALUES(?,?,?,'用户删除日程')").run(link.message_id, link.record_key, link.position_key);
      const deletedMessages = ids.map(id => eventRow(id).message_id).filter(Boolean);
      for (const id of ids) { db.prepare('DELETE FROM events WHERE id=?').run(id); db.prepare('DELETE FROM reminders_log WHERE event_id=?').run(id); }
      for (const link of links) if (!db.prepare('SELECT 1 FROM mail_record_events WHERE message_id=? AND record_key=?').get(link.message_id, link.record_key)) db.prepare("UPDATE mail_records SET state='ignored',user_confirmed=1,reason='用户删除此安排，原文保留' WHERE message_id=? AND record_key=?").run(link.message_id, link.record_key);
      for (const source of sources) {
        const records = db.prepare('SELECT state FROM mail_records WHERE message_id=?').all(source);
        if (records.some((r) => r.state !== 'ignored')) db.prepare('UPDATE mail_messages SET state=? WHERE id=?').run(records.some((r) => r.state === 'pending') ? 'pending' : 'resolved', source);
        else if (!db.prepare('SELECT 1 FROM mail_links WHERE message_id=?').get(source)) db.prepare("UPDATE mail_messages SET state='ignored',user_confirmed=1,reason='用户删除日程，原文保留' WHERE id=?").run(source);
      }
      syncSharedSessions(db);
      return { deleted: ids.length, deletedMessages };
    }),
    async 'mail.open'(input) { const url = eventRow(input.id).source_url; if (!url || !/^https?:\/\//i.test(url)) throw new Error('没有可打开的 HTTP/HTTPS 来源链接'); if (!ctx.services.openExternal) throw new Error('此环境不能打开外部链接'); await ctx.services.openExternal(new URL(url).href); },
    'reminder.rules': (input) => write(() => {
      if (Array.isArray(input.batch)) {
        const type = input.event_type;
        if (!types.includes(type) || !Array.isArray(input.initial)) throw new Error('规则参数无效');
        const current = db.prepare('SELECT * FROM reminder_rules WHERE event_type=? ORDER BY offset_minutes DESC').all(type);
        if (current.length !== input.initial.length || current.some((row,i) => {
          const old = input.initial[i];
          return row.id !== old.id || row.offset_minutes !== old.offset || !!row.enabled !== old.enabled || (row.channel || 'both') !== old.channel;
        })) throw new Error('规则已变化，请重新打开编辑器');
        const offsets = new Set(), ids = new Set();
        for (const row of input.batch) {
          if (!Number.isInteger(row.offset) || row.offset < 0 || row.offset > 10080 || offsets.has(row.offset)
              || typeof row.enabled !== 'boolean' || !['browser','email','both'].includes(row.channel)
              || (row.id != null && (!current.some(old => old.id === row.id) || ids.has(row.id)))) throw new Error('规则无效或重复，未保存任何修改');
          offsets.add(row.offset);
          ids.add(row.id);
        }
        db.prepare('DELETE FROM reminder_rules WHERE event_type=?').run(type);
        const insert = db.prepare('INSERT INTO reminder_rules(id,event_type,offset_minutes,enabled,channel) VALUES(?,?,?,?,?)');
        for (const row of [...input.batch].sort((a,b) => Number(a.id == null)-Number(b.id == null))) insert.run(row.id ?? null,type,row.offset,Number(row.enabled),row.channel);
        return { count: offsets.size };
      }
      const { id, event_type: type, offset_minutes: offset, enabled, create, remove, channel = 'both', all = false } = input;
      if (!types.includes(type) || typeof enabled !== 'boolean') throw new Error('提醒规则无效，请重新打开设置');
      if (all) {
        db.prepare('UPDATE reminder_rules SET enabled=? WHERE event_type=?').run(Number(enabled), type);
        return;
      }
      if (!Number.isInteger(offset) || offset < 0 || offset > 10080) throw new Error('提醒规则无效，提前量应为 0—10080 分钟');
      if (!['both', 'browser', 'email'].includes(channel)) throw new Error('投递渠道只能是桌面、邮件或两者');
      if (remove) {
        if (!Number.isSafeInteger(id) || !db.prepare('DELETE FROM reminder_rules WHERE id=? AND event_type=?').run(id, type).changes) {
          throw new Error('提醒规则已不存在，请重新打开设置');
        }
        return;
      }
      const existing = db.prepare('SELECT id FROM reminder_rules WHERE event_type=? AND offset_minutes=?').get(type, offset);
      if ((id != null || create) && existing && existing.id !== id) throw new Error('该安排类型已有相同的提前分钟数');
      if (id != null) {
        if (!Number.isSafeInteger(id) || !db.prepare('UPDATE reminder_rules SET offset_minutes=?,enabled=?,channel=? WHERE id=? AND event_type=?').run(offset, Number(enabled), channel, id, type).changes) {
          throw new Error('提醒规则已不存在，请重新打开设置');
        }
      } else db.prepare('INSERT INTO reminder_rules(event_type,offset_minutes,enabled,channel) VALUES(?,?,?,?) ON CONFLICT(event_type,offset_minutes) DO UPDATE SET enabled=excluded.enabled,channel=excluded.channel').run(type, offset, Number(enabled), channel);
    }),
    'reminder.tick': () => {
      const result = deliver(() => audit.tick(),
        (summary) => { reminderCheck = { state: 'completed', ...summary }; },
        () => { reminderCheck = { state: 'failed' }; });
      reminderCheck = { state: 'running' };
      return result;
    },
    'reminder.retry': (input) => write(() => audit.retry(input.id)),
    'smtp.test': () => { if (delivery) throw new Error('已有提醒投递正在处理'); emailTest = { state: 'sending' }; return deliver(async () => { try { const result = await audit.test((identity) => sendSMTP({ subject: '工作台 · SMTP 测试', text: '这是一条显式发送的邮件测试。' }, identity, true)); emailTest = { state: result.ok ? 'accepted' : 'failed', message: result.ok ? 'SMTP 已接受测试邮件' : 'SMTP 尚未配置完整' }; return result; } catch { emailTest = { state: 'failed', message: '发送失败，请检查网络与 SMTP 配置' }; } }); },
  };
  model = refreshModel();
  await write(() => {}, { historical: true });
  ctx.every(10000, () => { if (stopped || !ctx.config().reminders || delivery) return; delivery = write(() => audit.tick(), { skipIfUnchanged: true }).catch(() => ctx.log('提醒检查失败，请查看提醒审计')).finally(() => { delivery = null; }); });
  nextAutoSyncAt = Date.now() + autoSyncMinutes() * 60000;
  ctx.every(30000, async () => {
    if (stopped || !ctx.read().settings.autoSync) return;
    const minutes = autoSyncMinutes();
    if (!nextAutoSyncAt) nextAutoSyncAt = Date.now() + minutes * 60000;
    if (Date.now() < nextAutoSyncAt) return;
    nextAutoSyncAt = Date.now() + minutes * 60000;
    try { await sync.start({ mode: 'incremental' }); } catch { ctx.log('自动增量读取未启动，请检查配置、初次历史读取或当前任务'); }
  });
  const rendererSnapshot = () => {
    const settings = safeSettings(ctx.read().settings);
    const minutes = autoSyncMinutes();
    return {
      ...structuredClone(model), historyRevision,
      messageCount: db.prepare('SELECT COUNT(*) AS count FROM mail_messages').get().count,
      settings, smtp: safeSettings(ctx.read().smtp),
      // 定时读取是常驻计划任务，不在 jobs 表里；壳层要单独显示“下次读取”状态。
      autoRead: {
        enabled: !!settings.autoSync, minutes,
        next_at: settings.autoSync ? new Date(nextAutoSyncAt || Date.now() + minutes * 60000).toISOString() : null,
      },
      emailTest, reminderCheck, delivery_busy: !!delivery,
    };
  };
  return {
    commands,
    providers: {
      // 插件自己的 event.id 和主库 event.id 不是同一套编号；把 message_id 一并交给成长插件，
      // 足迹和成就跳转时才能落到主库里真正的那条日程。
      'growth.facts': () => {
        const byId = new Map(model.events.map((event) => [String(event.id), event]));
        return (ctx.read().facts || []).map((fact) => {
          const eventId = fact.data?.eventId ?? (String(fact.subject || '').startsWith('event:') ? String(fact.subject).slice(6) : null);
          const event = eventId === null || eventId === undefined ? null : byId.get(String(eventId));
          if (!event) return fact;
          return { ...fact, data: { ...(fact.data || {}), messageId: event.message_id, title: fact.data?.title || event.company } };
        });
      },
      'growth.sources': () => model.events.map((event) => ({ kind: 'event', id: String(event.id), title: event.company, messageId: event.message_id, pluginId: 'mail-workflow', pageId: 'timeline' })),
      'career.companies': () => model.companies.map(({ id, name, status, latest_stage }) => ({ id, name, status, latest_stage })),
    },
    rendererSnapshot,
    snapshot: () => ({ ...rendererSnapshot(),
      messages: db.prepare('SELECT id,account,sender,subject,received_at,state,reason,historical FROM mail_messages ORDER BY received_at DESC,id DESC').all(),
    }),
    async stop() { stopped = true; await sync.stop(); await delivery; },
    dispose: () => sql.close(),
  };
}
