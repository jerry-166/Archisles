import { randomUUID } from 'node:crypto';
import { MailError } from './mailStore.js';

export function createMailSync({ db, store, getSettings, sourceFactory, changed = () => {}, clock = () => new Date().toISOString() }) {
  db.exec(`CREATE TABLE IF NOT EXISTS mail_sync_jobs(id TEXT PRIMARY KEY, account TEXT NOT NULL, mode TEXT NOT NULL, options TEXT NOT NULL, anchor TEXT NOT NULL, state TEXT NOT NULL,
    scanned INTEGER DEFAULT 0, relevant INTEGER DEFAULT 0, pending INTEGER DEFAULT 0, interviews INTEGER DEFAULT 0, duplicates INTEGER DEFAULT 0, filtered INTEGER DEFAULT 0, errors INTEGER DEFAULT 0, oldest TEXT, newest TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT);
    CREATE TABLE IF NOT EXISTS mail_incremental(account TEXT PRIMARY KEY, through_at TEXT NOT NULL);`);
  db.prepare("UPDATE mail_sync_jobs SET state='interrupted',error='服务重启导致同步中断，可重新读取，已保存内容会自动去重' WHERE state IN ('running','cancelling')").run();
  let active = null;
  const job = (id) => db.prepare('SELECT * FROM mail_sync_jobs WHERE id=?').get(id);
  const jobs = () => db.prepare('SELECT * FROM mail_sync_jobs ORDER BY created_at DESC LIMIT 20').all();
  function options(input, anchor) {
    const mode = input.mode || 'count';
    if (mode === 'count') {
      const count = Number(input.count);
      if (!Number.isSafeInteger(count) || count < 1 || count > 1000000) throw new MailError('请输入 1—1000000 封之间的读取数量');
      return { mode, count };
    }
    if (mode === 'since') {
      // 浏览器将用户本地零点转换成带时区的 ISO；不按服务器所在时区猜测。
      if (typeof input.since !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(input.since) || !Number.isFinite(Date.parse(input.since)) || Date.parse(input.since) > Date.parse(anchor)) throw new MailError('请选择不晚于今天的起始日期');
      return { mode, since: new Date(input.since).toISOString() };
    }
    if (mode === 'incremental') {
      const last = db.prepare('SELECT through_at FROM mail_incremental WHERE account=?').get(getSettings().user);
      if (!last) throw new MailError('请先按封数或日期完成一次读取');
      return { mode, since: new Date(Date.parse(last.through_at) - 86400000).toISOString() };
    }
    throw new MailError('读取方式无效');
  }
  function start(input) {
    if (active) throw new MailError('已有邮件读取任务正在执行', 409);
    const config = getSettings(), anchor = clock();
    if (!config.user || !config.pass || !config.host) throw new MailError('请先设置邮箱读取账号和授权码');
    const selected = options(input, anchor), id = randomUUID();
    db.prepare('INSERT INTO mail_sync_jobs(id,account,mode,options,anchor,state,created_at) VALUES(?,?,?,?,?,\'running\',?)').run(id, config.user, selected.mode, JSON.stringify(selected), anchor, anchor);
    const context = { id, cancelled: false, source: null };
    active = context;
    context.done = run(context, config, selected, anchor).finally(() => { if (active === context) active = null; changed('mail'); });
    return job(id);
  }
  async function run(context, config, selected, anchor) {
    const counts = { scanned: 0, relevant: 0, pending: 0, duplicates: 0, filtered: 0, errors: 0 }, times = [], interviewIds = new Set();
    let source;
    const persist = () => db.prepare('UPDATE mail_sync_jobs SET scanned=?,relevant=?,pending=?,interviews=?,duplicates=?,filtered=?,errors=?,oldest=?,newest=? WHERE id=?')
      .run(counts.scanned, counts.relevant, counts.pending, interviewIds.size, counts.duplicates, counts.filtered, counts.errors, times.length ? times.reduce((a, b) => a < b ? a : b) : null, times.length ? times.reduce((a, b) => a > b ? a : b) : null, context.id);
    try {
      source = sourceFactory(config); context.source = source;
      if (context.cancelled) return;
      await source.open();
      const selection = await source.list({ anchor, since: selected.since });
      // UID 的顺序不能证明接收时间顺序；严格按 internalDate 选择最近 N 封。
      const messages = selection.messages.filter((m) => Number.isFinite(Date.parse(m.received_at)) && Date.parse(m.received_at) <= Date.parse(anchor)
        && (!selected.since || Date.parse(m.received_at) >= Date.parse(selected.since)));
      messages.sort((a, b) => Date.parse(b.received_at) - Date.parse(a.received_at) || Number(b.uid) - Number(a.uid));
      const chosen = selected.mode === 'count' ? messages.slice(0, selected.count) : messages;
      // 按时间正序整理业务历史；读取顺序不作为面试轮次。
      for (const metadata of chosen.reverse()) {
        if (context.cancelled) break;
        counts.scanned++; times.push(new Date(metadata.received_at).toISOString());
        try {
          const message = await source.read(metadata.uid);
          if (context.cancelled) break;
          const result = store.ingest(message, { account: config.user, historical: true, excludeSelf: config.excludeSelf !== false });
          if (result.event_id && db.prepare("SELECT id FROM events WHERE id=? AND event_type='interview'").get(result.event_id)) interviewIds.add(result.event_id);
          if (result.state === 'duplicate') counts.duplicates++;
          else if (['ignored', 'self_sent_filtered', 'system_outbound'].includes(result.state)) counts.filtered++;
          else { counts.relevant++; if (result.state === 'pending') counts.pending++; }
        } catch { counts.errors++; }
        persist(); if (counts.scanned % 10 === 0) changed('mail_progress');
        await new Promise((resolve) => setImmediate(resolve));
      }
      const state = context.cancelled ? 'cancelled' : counts.errors ? 'partial' : 'completed';
      db.prepare('UPDATE mail_sync_jobs SET state=?,finished_at=?,error=? WHERE id=?').run(state, clock(), counts.errors ? '部分邮件读取失败，可重新执行补齐' : null, context.id);
      if (state === 'completed') {
        // 历史任务不向后移动增量边界；首次完整读取只初始化，增量成功才推进。
        if (selected.mode === 'incremental') db.prepare('INSERT INTO mail_incremental VALUES(?,?) ON CONFLICT(account) DO UPDATE SET through_at=excluded.through_at').run(config.user, anchor);
        else db.prepare('INSERT OR IGNORE INTO mail_incremental VALUES(?,?)').run(config.user, anchor);
      }
    } catch {
      db.prepare('UPDATE mail_sync_jobs SET state=?,error=?,finished_at=? WHERE id=?').run(context.cancelled ? 'cancelled' : 'failed', context.cancelled ? null : '邮箱读取失败，请检查 IMAP 服务、账号授权码及网络', clock(), context.id);
    } finally {
      persist();
      if (context.cancelled && ['running', 'cancelling'].includes(job(context.id)?.state)) db.prepare("UPDATE mail_sync_jobs SET state='cancelled',finished_at=? WHERE id=?").run(clock(), context.id);
      await source?.close().catch(() => {});
    }
  }
  function cancel(id) {
    if (active?.id !== id) throw new MailError('该任务已经结束', 409);
    active.cancelled = true; active.source?.abort?.();
    db.prepare("UPDATE mail_sync_jobs SET state='cancelling' WHERE id=?").run(id);
    return job(id);
  }
  return { start, cancel, jobs, job, idle: async () => { await active?.done; } };
}
