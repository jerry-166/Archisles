import { randomUUID } from 'node:crypto';

// 网络读取在事务之外；每封信的归档、统计及持久化在同一串行事务内。
// 范围与成功边界沿用正式 mailSync 协议，适配本客户端异步持久化。
export function createSync({ db, write, getSettings, sourceFactory, ingest, clock, log }) {
  let active = null;
  const job = (id) => db.prepare('SELECT * FROM mail_sync_jobs WHERE id=?').get(id);
  async function execute(context, settings, options, anchor) {
    const counts = { scanned: 0, relevant: 0, pending: 0, duplicates: 0, filtered: 0, errors: 0 }, interviews = new Set(), times = [];
    const progress = () => db.prepare('UPDATE mail_sync_jobs SET scanned=?,relevant=?,pending=?,duplicates=?,filtered=?,errors=?,interviews=?,oldest=?,newest=? WHERE id=?').run(counts.scanned, counts.relevant, counts.pending, counts.duplicates, counts.filtered, counts.errors, interviews.size, times.length ? times.reduce((a, b) => a < b ? a : b) : null, times.length ? times.reduce((a, b) => a > b ? a : b) : null, context.id);
    try {
      context.source = sourceFactory(settings);
      if (context.cancelled) return;
      await context.source.open();
      const selection = await context.source.list({ anchor, since: options.since });
      const messages = selection.messages.filter((m) => Number.isFinite(Date.parse(m.received_at)) && Date.parse(m.received_at) <= Date.parse(anchor) && (!options.since || Date.parse(m.received_at) >= Date.parse(options.since))).sort((a, b) => Date.parse(b.received_at) - Date.parse(a.received_at) || Number(b.uid) - Number(a.uid));
      const chosen = options.mode === 'count' ? messages.slice(0, options.count) : messages;
      for (const metadata of chosen.reverse()) {
        if (context.cancelled) break;
        let message;
        try { message = await context.source.read(metadata.uid); } catch { counts.errors++; }
        if (context.cancelled) break;
        counts.scanned++; times.push(new Date(metadata.received_at).toISOString());
        let prepared;
        if (message) { try { prepared = await ingest.prepare({ ...message, received_at: metadata.received_at }); } catch { counts.errors++; } }
        await write(() => {
          if (prepared) {
            try {
              const result = ingest.commit(prepared, settings.user, true, settings.excludeSelf !== false);
              for (const id of [...(result.event_ids || []), result.event_id].filter(Boolean)) if (db.prepare("SELECT id FROM events WHERE id=? AND event_type='interview'").get(id)) interviews.add(id);
              if (result.state === 'duplicate') counts.duplicates++;
              else if (['ignored', 'self_sent_filtered', 'system_outbound'].includes(result.state)) counts.filtered++;
              else { counts.relevant++; if (result.state === 'pending') counts.pending++; }
            } catch { counts.errors++; }
          }
          progress();
        });
      }
      await write(() => {
        const state = context.cancelled ? 'cancelled' : counts.errors ? 'partial' : 'completed';
        progress();
        db.prepare('UPDATE mail_sync_jobs SET state=?,finished_at=?,error=? WHERE id=?').run(state, clock(), counts.errors ? '部分邮件读取失败，可重新执行补齐' : null, context.id);
        if (state === 'completed') {
          if (options.mode === 'incremental') db.prepare('INSERT INTO mail_incremental VALUES(?,?) ON CONFLICT(account) DO UPDATE SET through_at=excluded.through_at').run(settings.user, anchor);
          else db.prepare('INSERT OR IGNORE INTO mail_incremental VALUES(?,?)').run(settings.user, anchor);
        }
      });
    } catch {
      await write(() => { progress(); db.prepare('UPDATE mail_sync_jobs SET state=?,error=?,finished_at=? WHERE id=?').run(context.cancelled ? 'cancelled' : 'failed', context.cancelled ? null : '邮箱读取失败，请检查网络、IMAP 和授权配置；已保存部分会自动去重', clock(), context.id); });
    } finally {
      await context.source?.close().catch(() => {});
      if (context.cancelled && ['running', 'cancelling'].includes(job(context.id)?.state)) await write(() => db.prepare("UPDATE mail_sync_jobs SET state='cancelled',finished_at=? WHERE id=?").run(clock(), context.id));
    }
  }
  return {
    async start(input) {
      if (active) {
        if (active.starting || ['running', 'cancelling'].includes(job(active.id)?.state)) throw new Error('已有邮件读取任务正在执行');
        await active.done;
      }
      if (active) throw new Error('已有邮件读取任务正在执行');
      const settings = getSettings(), anchor = clock(), mode = input.mode || 'count';
      if (!settings.host || !settings.user || !settings.pass) throw new Error('请先设置邮箱读取账号与授权码');
      let options;
      if (mode === 'count') { const count = Number(input.count); if (!Number.isSafeInteger(count) || count < 1 || count > 1000000) throw new Error('读取封数应为 1—1000000'); options = { mode, count }; }
      else if (mode === 'since') { if (typeof input.since !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(input.since) || !Number.isFinite(Date.parse(input.since)) || Date.parse(input.since) > Date.parse(anchor)) throw new Error('起始日期无效或晚于现在'); options = { mode, since: new Date(input.since).toISOString() }; }
      else if (mode === 'incremental') { const last = db.prepare('SELECT through_at FROM mail_incremental WHERE account=?').get(settings.user); if (!last) throw new Error('请先完成一次按封数或日期的读取'); options = { mode, since: new Date(Date.parse(last.through_at) - 86400000).toISOString() }; }
      else throw new Error('读取方式无效');
      const id = randomUUID();
      const context = { id, cancelled: false, source: null, starting: true }; active = context;
      const persisted = write(() => db.prepare("INSERT INTO mail_sync_jobs(id,account,mode,options,anchor,state,created_at) VALUES(?,?,?,?,?,'running',?)").run(id, settings.user, mode, JSON.stringify(options), anchor, anchor));
      context.done = persisted.then(() => { context.starting = false; return execute(context, settings, options, anchor); }).catch(() => log('邮件任务保存失败，请核对最近已保存记录后重新读取')).finally(() => { if (active === context) active = null; });
      await persisted;
      return job(id);
    },
    async cancel(id) { if (active?.id !== id) throw new Error('该任务已经结束'); active.cancelled = true; active.source?.abort?.(); await write(() => db.prepare("UPDATE mail_sync_jobs SET state='cancelling' WHERE id=? AND state='running'").run(id)); return job(id); },
    async stop() { if (!active) return; active.cancelled = true; active.source?.abort?.(); await active.done; },
    idle: () => active?.done || Promise.resolve(),
  };
}
