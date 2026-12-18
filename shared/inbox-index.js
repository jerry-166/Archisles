// 两个库按账号、来源和来源编号合并，插件副本优先。正文不进入搜索索引。
export function inboxPage(db, tables, query) {
  const names = new Map((tables?.companies || []).map(row => [row.id, row.name]));
  const plugin = (tables?.mail_messages || []).map(m => [String(m.id), m.account, m.source, m.source_id,
    m.received_at, m.sender, m.subject, m.state, m.reason, m.candidate, names.get(m.company_id)]);
  const params = [JSON.stringify(plugin)];
  const filters = [];
  for (const [key, condition] of [['status','state=?'],['from','received_at>=?'],['to','received_at<?']]) {
    if (query.get(key)) { filters.push(condition); params.push(query.get(key)); }
  }
  if (query.get('scope') === 'relevant') filters.push("state IN ('pending','resolved')");
  if (query.get('scope') === 'noise') filters.push("state NOT IN ('pending','resolved')");
  if (query.get('q')) {
    filters.push("instr(lower(coalesce(subject,'')||' '||coalesce(sender,'')||' '||coalesce(company,'')||' '||coalesce(candidate,'')),lower(?))>0");
    params.push(query.get('q'));
  }
  const page = Math.max(0, Number.parseInt(query.get('page'), 10) || 0);
  const base = `WITH p(id,account,source,source_id,received_at,sender,subject,state,reason,candidate,company) AS MATERIALIZED (
    SELECT ${Array.from({length:11},(_,i)=>"json_extract(value,'$["+i+"]')").join(',')} FROM json_each(?)
  ), combined AS (
    SELECT id,received_at,sender,subject,state,reason,candidate,company,1 AS remote FROM p
    UNION ALL
    SELECT CASE WHEN EXISTS(SELECT 1 FROM p WHERE p.id=m.id) THEN 'local::'||m.id ELSE m.id END,
      m.received_at,m.sender,m.subject,m.state,m.reason,m.candidate,c.name,0
    FROM mail_messages m LEFT JOIN companies c ON c.id=m.company_id
    WHERE NOT EXISTS(SELECT 1 FROM p WHERE p.account IS m.account AND p.source IS m.source AND p.source_id=m.source_id AND m.source_id<>'')
  ) SELECT * FROM combined ${filters.length ? 'WHERE '+filters.join(' AND ') : ''}`;
  const total = db.prepare('SELECT COUNT(*) n FROM (' + base + ')').get(...params).n;
  const current = Math.min(page, Math.max(0, Math.ceil(total/50)-1));
  const rows = db.prepare(base + ' ORDER BY received_at DESC, remote DESC, id DESC LIMIT 50 OFFSET ?').all(...params, current*50);
  for (const row of rows) {
    try { row.candidate = JSON.parse(row.candidate || '{}'); } catch { row.candidate = {}; }
  }
  return { rows, total, current };
}
