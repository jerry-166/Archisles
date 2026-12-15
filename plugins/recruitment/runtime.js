import { readFile, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

const PAGE = 'https://campus.sma-wiki.cn/campus/campus_recruit.html';
const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 24);
const statuses = ['pending', 'interested', 'applied', 'ignored'];
const degrees = ['unlimited', 'associate', 'bachelor', 'master', 'phd'];
const string = (value, max = 20000) => String(value ?? '').slice(0, max);
export function parseMeta(html) {
  const anchor = /\bconst\s+META\s*=\s*\{/.exec(html);
  if (!anchor) throw new Error('校招库页面格式已改变：缺少 META');
  const start = anchor.index + anchor[0].lastIndexOf('{');
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < html.length; i++) {
    const char = html[i];
    if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; continue; }
    if (char === '"') { quoted = true; continue; }
    if (char === '{') depth++;
    if (char === '}' && --depth === 0) {
      const meta = JSON.parse(html.slice(start, i + 1));
      if (!['number', 'string'].includes(typeof meta.ver) || !Array.isArray(meta.files) || !meta.files.length || meta.files.length > 100 || meta.files.some((f) => typeof f !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(f) || f.includes('..') || f.endsWith('.'))) throw new Error('校招库清单无效');
      return meta;
    }
  }
  throw new Error('校招库 META 不完整');
}
function filter(row, settings) {
  if (row.image_only) return { filter_status: 'image_only', filter_reason: '图片海报，未做文本抽取' };
  if (row.is_recruitment === false) return { filter_status: 'not_recruitment', filter_reason: '非招聘内容' };
  if (!settings.keepDegrees.includes(row.degree_min)) return { filter_status: 'filtered_degree', filter_reason: `学历要求 ${row.degree_min} 不在保留范围` };
  if (row.major_requirement && !/不限/.test(row.major_requirement) && !settings.majorWhitelist.some((word) => row.major_requirement.includes(word))) return { filter_status: 'filtered_major', filter_reason: `专业要求未命中白名单：${row.major_requirement.slice(0, 80)}` };
  return { filter_status: 'kept', filter_reason: '' };
}
function normalize(raw, source) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('招聘记录必须是对象');
  const company = string(raw.company, 500), position = string(raw.position ?? raw.positions, 2000);
  const identity = source === 'sma' ? `${company}|${raw.batch || ''}|${position}|${raw.location || ''}` : string(raw.message_id ?? raw.id ?? hash(JSON.stringify(raw)), 1000);
  if (!company && !position && !raw.image_only && !raw.raw_snippet && !raw.content) throw new Error('招聘记录缺少公司、岗位或原文');
  const degree = raw.degree_min || 'unlimited';
  if (!degrees.includes(degree)) throw new Error(`学历档位无效：${degree}`);
  return { id: `${source}:${hash(identity)}`, source, company, position, location: string(raw.location, 1000), degree_min: degree, major_requirement: string(raw.major_requirement, 2000),
    batch: string(raw.batch, 200), industry: string(raw.industry, 200), nature: string(raw.nature, 200), full_date: string(raw.fullDate ?? raw.full_date ?? raw.msg_time, 100),
    apply_url: string(raw.appLink ?? raw.apply_url, 4096), source_url: string(raw.sourceLink ?? raw.source_url, 4096), raw_snippet: string(raw.raw_snippet ?? raw.content ?? JSON.stringify(raw)),
    image_url: string(raw.image_url, 4096), image_only: !!raw.image_only, is_recruitment: raw.is_recruitment !== false, evaluation: string(raw.evaluation), is_key: !!raw.isKey };
}
function rowsOf(value) {
  const rows = Array.isArray(value) ? value : value?.postings || value?.data;
  if (!Array.isArray(rows) || rows.length > 30000) throw new Error('请提供不超过 30000 条记录的 JSON 数组');
  return rows;
}

export async function createPlugin(ctx) {
  await ctx.initialize({ version: 1, postings: [], settings: { keepDegrees: ['unlimited', 'bachelor'], majorWhitelist: [] }, cursor: null, job: null });
  if (ctx.read().version !== 1) throw new Error('招聘数据版本不受支持，请使用兼容客户端');
  if (ctx.read().job?.status === 'running') await ctx.mutate((data) => { data.job.status = 'interrupted'; data.job.error = '上次同步被中断，可重新同步'; });
  let task = null, controller = null;
  const clock = ctx.services.clock || (() => new Date().toISOString());
  const upsert = (data, normalized) => {
    const existing = new Map(data.postings.map((row, index) => [row.id, { row, index }]));
    let imported = 0, updated = 0;
    const byId = new Map();
    for (const row of normalized) if (!byId.has(row.id) || row.full_date >= byId.get(row.id).full_date) byId.set(row.id, row);
    for (const row of byId.values()) {
      const item = existing.get(row.id), old = item?.row;
      const next = { ...row, status: old?.status || 'pending', user_overridden: !!old?.user_overridden, first_seen_at: old?.first_seen_at || clock(), updated_at: clock(), ...filter(row, data.settings) };
      if (old?.user_overridden) { next.filter_status = old.filter_status; next.filter_reason = old.filter_reason; }
      if (old) { data.postings[item.index] = next; updated++; }
      else { data.postings.push(next); imported++; }
    }
    return { imported, updated };
  };
  async function fetchText(url, limit = 16 * 1024 * 1024) {
    const response = await (ctx.services.fetch || fetch)(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]), redirect: 'error' });
    if (!response.ok) throw new Error(`校招库读取失败：HTTP ${response.status}`);
    if (Number(response.headers?.get('content-length')) > limit) throw new Error('校招库文件过大');
    const reader = response.body?.getReader?.();
    if (!reader) { const text = await response.text(); if (Buffer.byteLength(text) > limit) throw new Error('校招库文件过大'); return text; }
    const parts = []; let bytes = 0;
    try { while (true) { const { value, done } = await reader.read(); if (done) break; bytes += value.byteLength; if (bytes > limit) throw new Error('校招库文件过大'); parts.push(Buffer.from(value)); } }
    finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    return Buffer.concat(parts).toString('utf8');
  }
  async function sync(input) {
    try {
      const meta = parseMeta(await fetchText(PAGE, 8 * 1024 * 1024));
      if (!input.force && ctx.read().cursor?.ver === meta.ver) {
        await ctx.mutate((data) => { data.job = { ...data.job, status: 'unchanged', finished_at: clock() }; }); return;
      }
      const rows = [];
      for (const file of meta.files) {
        rows.push(...rowsOf(JSON.parse(await fetchText(`https://campus.sma-wiki.cn/campus/data/${file}.json`))).map((row) => normalize(row, 'sma')));
        if (rows.length > 30000) throw new Error('校招库记录超过安全上限');
        await ctx.mutate((data) => { data.job.files_done++; data.job.rows = rows.length; });
      }
      controller.signal.throwIfAborted();
      await ctx.mutate((data, effects) => {
        const result = upsert(data, rows);
        data.cursor = { ver: meta.ver, last_sync_at: clock(), ...result };
        data.job = { ...data.job, status: 'completed', finished_at: clock(), ...result };
        effects.emit('recruitment.changed', result);
      });
    } catch (error) {
      await ctx.mutate((data) => { data.job = { ...data.job, status: controller.signal.aborted ? 'cancelled' : 'failed', finished_at: clock(), error: controller.signal.aborted ? '同步已取消，原数据与游标保留' : error.message }; });
    } finally { task = null; controller = null; }
  }
  return {
    commands: {
      async 'postings.import'(input) {
        let value = input.records;
        if (value === undefined) {
          const file = input.path || await ctx.services.pickFile?.(['json']); if (!file) return { cancelled: true };
          if ((await stat(file)).size > 20 * 1024 * 1024) throw new Error('导入文件超过 20MB');
          value = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
        }
        const source = input.source === 'sma' ? 'sma' : 'wechat';
        const normalized = rowsOf(value).map((row) => normalize(row, source));
        return ctx.mutate((data, effects) => { const result = upsert(data, normalized); effects.emit('recruitment.changed', result); return result; });
      },
      'postings.status': (input) => ctx.mutate((data) => {
        if (!statuses.includes(input.status)) throw new Error('投递状态无效');
        const row = data.postings.find((p) => p.id === input.id); if (!row) throw new Error('招聘记录不存在');
        row.status = input.status; row.updated_at = clock(); return row;
      }),
      'postings.recover': (input) => ctx.mutate((data) => {
        const row = data.postings.find((p) => p.id === input.id); if (!row) throw new Error('招聘记录不存在');
        row.filter_status = 'kept'; row.filter_reason = '用户手动捞回'; row.user_overridden = true; return row;
      }),
      'postings.settings': (input) => ctx.mutate((data) => {
        if (!Array.isArray(input.keepDegrees) || input.keepDegrees.some((d) => !degrees.includes(d)) || !Array.isArray(input.majorWhitelist) || input.majorWhitelist.some((w) => typeof w !== 'string' || !w.trim() || w.length > 100) || input.majorWhitelist.length > 100) throw new Error('学历或专业过滤设置无效');
        data.settings = { keepDegrees: [...new Set(input.keepDegrees)], majorWhitelist: [...new Set(input.majorWhitelist.map((w) => w.trim()))] };
        for (const row of data.postings) if (!row.user_overridden) Object.assign(row, filter(row, data.settings));
      }),
      async 'postings.open'(input) {
        const row = ctx.read().postings.find((p) => p.id === input.id); if (!row) throw new Error('招聘记录不存在');
        const url = new URL(input.source ? row.source_url : row.apply_url);
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只支持 HTTP 或 HTTPS 链接');
        if (!ctx.services.openExternal) throw new Error('此环境不能打开链接');
        await ctx.services.openExternal(url.href);
      },
      async 'sma.sync'(input) {
        if (task) {
          if (ctx.read().job?.status === 'running') throw new Error('已有校招库同步任务');
          await task;
        }
        controller = new AbortController();
        const job = { id: randomUUID(), status: 'running', started_at: clock(), files_done: 0, rows: 0 };
        await ctx.mutate((data) => { data.job = job; });
        task = sync(input); return job;
      },
      'sma.cancel': () => { controller?.abort(); return { cancelled: !!task }; },
    },
    snapshot: () => ctx.read(),
    // 壳层只需要任务状态和来源规模：一万四千条记录如果跟着每次快照跨进程，
    // 顶栏每刷新一次都要传十几兆，通知和任务面板都会明显卡顿。
    shellSnapshot: () => {
      // 只读引用就够：不给一万四千条记录做一次深拷贝。
      const data = typeof ctx.peek === 'function' ? ctx.peek() : ctx.read();
      const counts = { total: data.postings.length, wechat: 0, sma: 0 };
      for (const row of data.postings) {
        if (row.source === 'sma') counts.sma += 1;
        else if (row.source === 'wechat') counts.wechat += 1;
      }
      return { version: data.version, settings: data.settings, cursor: data.cursor, job: data.job, counts };
    },
    async stop() { controller?.abort(); await task; },
    dispose() {},
  };
}
