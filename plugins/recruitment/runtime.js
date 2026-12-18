/**
 * 招聘插件运行时（v2）：明细进 SQLite（shared/recruitment-store.js），插件状态只留设置、任务与游标。
 *
 * 主线是微信群接入（见 docs/plans/2026-12-11-recruitment-sources-todo.md）：
 *   - 多个来源按表驱动：校招库 + 每个微信群一行 recruitment_sources，各写各的游标与任务；
 *   - 定时同步默认 2 小时一次（每群的 schedule 可改），失败或取消时游标不前移；
 *   - 拉取走本机 WeChatDataAnalysis 的 MCP（wechat-mcp.js），规则抽取（extract.js），
 *     置信度 ≥ 0.7 直接入库，< 0.7 进待确认队列（candidates.*），图片标 image_only 先入库；
 *   - 原文只留 24 小时，过期清正文与昵称，仅留 server_id 用于去重。
 *
 * 兼容：如果运行环境没有 recruitmentStore 服务（孤立测试/旧壳层），旧的 postings.* 命令退回
 * 内存里的 data.postings 行为，不会因为缺服务而启用失败。
 */
import { readFile, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createWechatClient, DEFAULT_WECHAT_MCP_URL, WECHAT_PAGE_SIZE } from './wechat-mcp.js';
import { createLocalWechatReader, cleanupLocalSnapshots } from './wechat-local.js';
import { extractMessage, normalizeMessage } from './extract.js';
import {
  DEFAULT_WECHAT_MESSAGE_TYPES, WECHAT_MESSAGE_TYPES, WECHAT_MESSAGE_TYPE_VALUES,
  normalizeMessageTypes,
} from './wechat-filter.js';
import { DEFAULT_SCHEDULE, WECHAT_SCHEMA } from '../../shared/recruitment-store.js';

const PAGE = 'https://campus.sma-wiki.cn/campus/campus_recruit.html';
const AUTO_INGEST_CONFIDENCE = 0.7;
const SYNC_MAX_MESSAGES = 200;
const PAGE_GAP_MS = 300;
const TICK_MS = 60 * 1000;
const SCHEDULE_FALLBACK_MS = 2 * 60 * 60 * 1000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 24);
const statuses = ['pending', 'interested', 'applied', 'ignored'];
const degrees = ['unlimited', 'associate', 'bachelor', 'master', 'phd'];
const string = (value, max = 20000) => String(value ?? '').slice(0, max);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

/** 学历/专业/图片/非招聘的筛选口径；majorWhitelist 为空表示不按专业过滤。 */
export function applyFilter(row, settings) {
  const keepDegrees = Array.isArray(settings?.keepDegrees) ? settings.keepDegrees : degrees;
  const majorWhitelist = Array.isArray(settings?.majorWhitelist) ? settings.majorWhitelist : [];
  if (row.image_only) return { filter_status: 'image_only', filter_reason: '图片海报，未做文本抽取' };
  if (row.is_recruitment === false) return { filter_status: 'not_recruitment', filter_reason: '非招聘内容' };
  if (!keepDegrees.includes(row.degree_min || 'unlimited')) return { filter_status: 'filtered_degree', filter_reason: `学历要求 ${row.degree_min} 不在保留范围` };
  if (majorWhitelist.length && row.major_requirement && !/不限/.test(row.major_requirement) && !majorWhitelist.some((word) => row.major_requirement.includes(word))) {
    return { filter_status: 'filtered_major', filter_reason: `专业要求未命中白名单：${row.major_requirement.slice(0, 80)}` };
  }
  return { filter_status: 'kept', filter_reason: '' };
}

function normalize(raw, source) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('招聘记录必须是对象');
  const company = string(raw.company, 500), position = string(raw.position ?? raw.positions, 2000);
  const identity = source === 'sma' ? `${company}|${raw.batch || ''}|${position}|${raw.location || ''}` : string(raw.message_id ?? raw.id ?? hash(JSON.stringify(raw)), 1000);
  if (!company && !position && !raw.image_only && !raw.raw_snippet && !raw.content) throw new Error('招聘记录缺少公司、岗位或原文');
  const degree = raw.degree_min || 'unlimited';
  if (!degrees.includes(degree)) throw new Error(`学历档位无效：${degree}`);
  return {
    id: `${source}:${hash(identity)}`, source, company, position, location: string(raw.location, 1000), degree_min: degree,
    major_requirement: string(raw.major_requirement, 2000), batch: string(raw.batch, 200), industry: string(raw.industry, 200),
    nature: string(raw.nature, 200), full_date: string(raw.fullDate ?? raw.full_date ?? raw.msg_time, 100),
    apply_url: string(raw.appLink ?? raw.apply_url, 4096), source_url: string(raw.sourceLink ?? raw.source_url, 4096),
    raw_snippet: string(raw.raw_snippet ?? raw.content ?? JSON.stringify(raw)), image_url: string(raw.image_url, 4096),
    image_only: !!raw.image_only, is_recruitment: raw.is_recruitment !== false, evaluation: string(raw.evaluation), is_key: !!raw.isKey,
  };
}

function rowsOf(value) {
  const rows = Array.isArray(value) ? value : value?.postings || value?.data;
  if (!Array.isArray(rows) || rows.length > 30000) throw new Error('请提供不超过 30000 条记录的 JSON 数组');
  return rows;
}

/** '2h' / '30m' / 'off' / '' → 毫秒；空或 off 表示不自动同步。 */
export function parseScheduleMs(schedule) {
  const value = String(schedule ?? '').trim();
  if (!value || /^off$/i.test(value)) return null;
  const match = /^(\d+)\s*([mh])$/i.exec(value);
  if (!match) return SCHEDULE_FALLBACK_MS;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return SCHEDULE_FALLBACK_MS;
  return amount * (match[2].toLowerCase() === 'h' ? 3600 * 1000 : 60 * 1000);
}

/** 规则候选 → job_postings 记录（套用当前筛选口径）。 */
export function candidateToPosting(candidate, settings) {
  const verdict = applyFilter({
    image_only: !!candidate.image_only,
    is_recruitment: candidate.is_recruitment !== false,
    degree_min: candidate.degree_min || 'unlimited',
    major_requirement: candidate.major_requirement || '',
  }, settings);
  const extras = { ...(candidate.extras || {}) };
  if (candidate.reason) extras.reason = candidate.reason;
  if (candidate.source_url) extras.source_url = candidate.source_url;
  if (candidate.image_url) extras.image_url = candidate.image_url;
  return {
    message_id: candidate.message_id,
    server_id: candidate.server_id || candidate.message_id,
    msg_time: candidate.msg_time || '', sender: candidate.sender || '',
    company: candidate.company || '', position: candidate.position || '',
    degree_min: candidate.degree_min || 'unlimited', major_requirement: candidate.major_requirement || '',
    info_session_time: candidate.info_session_time || '', location: candidate.location || '',
    apply_url: candidate.apply_url || '', raw_snippet: candidate.raw_snippet || '',
    image_url: candidate.extras?.image_url || '',
    confidence: Number.isFinite(Number(candidate.confidence)) ? Number(candidate.confidence) : null,
    extras, status: 'pending', user_overridden: 0, ...verdict,
  };
}

export async function createPlugin(ctx) {
  const defaults = {
    version: 2, postings: [],
    settings: { keepDegrees: ['unlimited', 'bachelor'], majorWhitelist: [] },
    cursor: null, job: null,
    wechat: { job: null, url: DEFAULT_WECHAT_MCP_URL, token_enc: '', account: '' },
    legacy_archived: null,
  };
  await ctx.initialize(defaults);
  const clock = ctx.services?.clock || (() => new Date().toISOString());
  const storeService = () => ctx.services?.recruitmentStore || null;
  const requireStore = () => {
    const store = storeService();
    if (!store) throw new Error('招聘数据库不可用，请重新打开客户端');
    return store;
  };
  const sleep = ctx.services?.sleep || wait;
  const peek = () => (typeof ctx.peek === 'function' ? ctx.peek() : ctx.read());
  const settingsOf = (data) => data?.settings || defaults.settings;
  const configuredMessageTypes = (data, source) => {
    const value = source?.config?.message_types ?? data?.wechat?.message_types;
    const list = normalizeMessageTypes(value, DEFAULT_WECHAT_MESSAGE_TYPES);
    return list.length ? list : [...DEFAULT_WECHAT_MESSAGE_TYPES];
  };

  // 旧版插件把 1.4 万条校招库明细塞在 state.json（31 MB）；第一次带存储服务启动时归档到磁盘再从状态里移除。
  const initial = peek();
  if (storeService() && initial?.version !== 2) {
    const legacyPostings = Array.isArray(initial?.postings) ? initial.postings : [];
    try {
      const archived = legacyPostings.length ? await storeService().archiveLegacyPostings(legacyPostings) : { count: 0, file: null };
      await ctx.mutate((data) => {
        data.postings = [];
        data.version = 2;
        data.legacy_archived = { count: archived.count, file: archived.file, at: clock() };
        data.wechat = { job: null, url: DEFAULT_WECHAT_MCP_URL, token_enc: '', account: '', ...(data.wechat || {}) };
      });
    } catch (error) { ctx.log?.(`旧招聘明细归档失败：${error.message}`); }
  }
  const boot = peek();
  if (boot?.job?.status === 'running') await ctx.mutate((data) => { data.job = { ...data.job, status: 'interrupted', error: '上次同步被中断，可重新同步' }; });
  if (boot?.wechat?.job?.status === 'running') await ctx.mutate((data) => { data.wechat.job = { ...data.wechat.job, status: 'interrupted', error: '上次同步被中断，可重新同步' }; });
  // 本地直连兜底生成的明文快照只在运行期缓存，启动时先清掉上次可能残留的副本。
  if (ctx.services?.dataDir) await cleanupLocalSnapshots(ctx.services.dataDir);

  let smaTask = null, smaController = null;
  let wechatTask = null, wechatController = null;

  const legacyUpsert = (data, normalized) => {
    const postings = Array.isArray(data.postings) ? data.postings : [];
    const existing = new Map(postings.map((row, index) => [row.id, { row, index }]));
    let imported = 0, updated = 0;
    const byId = new Map();
    for (const row of normalized) if (!byId.has(row.id) || row.full_date >= byId.get(row.id).full_date) byId.set(row.id, row);
    for (const row of byId.values()) {
      const item = existing.get(row.id), old = item?.row;
      const next = { ...row, status: old?.status || 'pending', user_overridden: !!old?.user_overridden, first_seen_at: old?.first_seen_at || clock(), updated_at: clock(), ...applyFilter(row, settingsOf(data)) };
      if (old?.user_overridden) { next.filter_status = old.filter_status; next.filter_reason = old.filter_reason; }
      if (old) { postings[item.index] = next; updated++; } else { postings.push(next); imported++; }
    }
    data.postings = postings;
    return { imported, updated };
  };

  async function fetchText(url, limit = 16 * 1024 * 1024) {
    const response = await (ctx.services?.fetch || fetch)(url, { signal: AbortSignal.any([smaController.signal, AbortSignal.timeout(20000)]), redirect: 'error' });
    if (!response.ok) throw new Error(`校招库读取失败：HTTP ${response.status}`);
    if (Number(response.headers?.get('content-length')) > limit) throw new Error('校招库文件过大');
    const reader = response.body?.getReader?.();
    if (!reader) { const content = await response.text(); if (Buffer.byteLength(content) > limit) throw new Error('校招库文件过大'); return content; }
    const parts = []; let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) throw new Error('校招库文件过大');
        parts.push(Buffer.from(value));
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    return Buffer.concat(parts).toString('utf8');
  }

  async function runSmaSync(input = {}) {
    const signal = smaController.signal;
    const store = storeService();
    try {
      const meta = parseMeta(await fetchText(PAGE, 8 * 1024 * 1024));
      if (!input.force && peek().cursor?.ver === meta.ver) {
        await ctx.mutate((data) => { data.job = { ...data.job, status: 'unchanged', finished_at: clock() }; });
        return;
      }
      const collected = [];
      for (const file of meta.files) {
        const payload = JSON.parse(await fetchText(`https://campus.sma-wiki.cn/campus/data/${file}.json`));
        for (const raw of rowsOf(payload)) {
          collected.push({
            rid: string(raw.rid ?? raw.id, 100), full_date: string(raw.fullDate ?? raw.full_date, 100),
            company: string(raw.company ?? raw.name, 500), batch: string(raw.batch, 200), industry: string(raw.industry, 200),
            nature: string(raw.nature, 200), location: string(raw.location, 1000), positions: string(raw.positions ?? raw.position, 4000),
            source_link: string(raw.sourceLink ?? raw.source_url, 2048), app_link: string(raw.appLink ?? raw.apply_url, 2048),
            evaluation: string(raw.evaluation), is_key: !!raw.isKey,
          });
        }
        if (collected.length > 30000) throw new Error('校招库记录超过安全上限');
        await ctx.mutate((data) => { data.job.files_done++; data.job.rows = collected.length; });
      }
      signal.throwIfAborted();
      let result;
      if (store) result = await store.ingestSma(collected);
      else await ctx.mutate((data) => { result = legacyUpsert(data, collected.map((row) => normalize({ ...row, position: row.positions, source_url: row.source_link, apply_url: row.app_link }, 'sma'))); });
      await ctx.mutate((data, effects) => {
        data.cursor = { ver: meta.ver, last_sync_at: clock(), ...result };
        data.job = { ...data.job, status: 'completed', finished_at: clock(), ...result };
        effects.emit('recruitment.changed', result);
      });
    } catch (error) {
      await ctx.mutate((data) => { data.job = { ...data.job, status: signal.aborted ? 'cancelled' : 'failed', finished_at: clock(), error: signal.aborted ? '同步已取消，原数据与游标保留' : error.message }; });
    }
  }

  async function readToken() {
    const secret = peek()?.wechat?.token_enc || '';
    if (!secret) return '';
    if (ctx.services?.secrets?.decrypt) {
      try { return String(await ctx.services.secrets.decrypt(secret)); } catch { return ''; }
    }
    return String(secret);
  }

  async function wechatClient() {
    const config = peek()?.wechat || {};
    const factory = ctx.services?.wechatMcpFactory || createWechatClient;
    return factory({
      url: config.url || DEFAULT_WECHAT_MCP_URL, token: await readToken(),
      fetchImpl: ctx.services?.fetch, account: config.account || '',
    });
  }

  function localWechatReader() {
    const config = peek()?.wechat || {};
    const factory = ctx.services?.wechatLocalFactory || createLocalWechatReader;
    return factory({
      dataDir: ctx.services?.dataDir || path.join(os.tmpdir(), 'action-workbench'),
      account: config.account || '',
      logger: (message) => ctx.log?.(message),
    });
  }

  /** MCP 是增强方案，优先走；WDA 不在时回退本地直连内核（WDA 代码逻辑，兜底）。 */
  async function activeWechatReader() {
    const mcp = await wechatClient();
    const mcpStatus = await mcp.status();
    if (mcpStatus.connected) return { kind: 'mcp', client: mcp, status: { ...mcpStatus, channel: 'mcp' } };
    let local = null;
    let localStatus;
    try {
      local = localWechatReader();
      localStatus = await local.status();
    } catch (error) {
      localStatus = { connected: false, code: error.code || 'local_error', message: error.message || '本地直连不可用', accounts: [] };
    }
    if (localStatus.connected) {
      const detail = String(localStatus.message || '').replace(/^本地直连（WDA 内核兜底）\s*·?\s*/, '');
      return {
        kind: 'local', client: local,
        status: { ...localStatus, channel: 'local', mcp: mcpStatus, message: `MCP 未连接，已切换本地直连（WDA 内核兜底）${detail ? ` · ${detail}` : ''}` },
      };
    }
    return {
      kind: null, client: null,
      status: {
        connected: false, code: mcpStatus.code || localStatus.code || 'not_connected', channel: 'none', accounts: localStatus.accounts || [],
        message: `WeChatDataAnalysis MCP 不可用（${mcpStatus.message || mcpStatus.code || '未连接'}）；本地直连也不可用（${localStatus.message || localStatus.code || '未知原因'}）`,
        mcp: mcpStatus, local: localStatus,
      },
    };
  }

  async function checkWechatStatus() {
    try { return (await activeWechatReader()).status; }
    catch (error) { return { connected: false, code: error.code || 'config', message: error.message || '检测失败', accounts: [] }; }
  }

  /** 单个微信群的同步：分页拉取 → 去重 → 规则抽取 → 高置信度入库 / 低置信度入队列 → 推进游标。 */
  async function runWechatSync(sourceId, { trigger = 'manual', maxMessages = SYNC_MAX_MESSAGES, signal } = {}) {
    const store = requireStore();
    const source = await store.getSource(sourceId);
    if (!source) throw new Error('来源不存在');
    if (source.adapter !== 'wechat-group') throw new Error('这个来源不支持同步');
    const job = {
      id: randomUUID(), source_id: sourceId, source_name: source.name, trigger, status: 'running', stage: 'connecting', channel: null,
      started_at: clock(), finished_at: null, pulled: 0, matched: 0, skipped: 0, filtered: 0, ingested: 0, updated: 0, queued: 0, error: null,
    };
    const writeJob = async (patch = {}, emit = false) => {
      Object.assign(job, patch);
      await ctx.mutate((data, effects) => {
        data.wechat = data.wechat || { job: null, url: DEFAULT_WECHAT_MCP_URL, token_enc: '', account: '' };
        data.wechat.job = { ...job };
        if (emit) effects.emit('recruitment.changed', { source_id: sourceId, status: job.status });
      });
    };
    await writeJob({}, true);
    try {
      const active = await activeWechatReader();
      if (!active.client) throw new Error(active.status.message || 'WeChatDataAnalysis 未连接，请先打开应用并开启 MCP 服务');
      const client = active.client;
      await writeJob({ stage: 'fetching', channel: active.kind });
      const roomId = String(source.config?.room_id || sourceId.replace(/^wechat:/, ''));
      const cursor = source.cursor || null;
      const cursorTime = cursor?.last_msg_time ? Date.parse(cursor.last_msg_time) : NaN;
      // 24 小时清理后缓存为空：忽略旧游标重新拉最近一批，过期原文才能恢复展示；有新缓存时仍按游标增量。
      const ignoreCursor = !Number(source.message_count || 0);
      const seen = new Set();
      const fresh = [];
      let offset = 0, pulled = 0, reachedCursor = false;
      while (offset < maxMessages) {
        if (signal?.aborted) throw Object.assign(new Error('同步已取消'), { code: 'cancelled' });
        let page = null;
        let attempt = 0;
        for (;;) {
          try { page = await client.messages(roomId, { limit: WECHAT_PAGE_SIZE, offset }); break; }
          catch (error) {
            if (['unauthorized', 'config'].includes(error.code) || attempt >= 2) throw error;
            attempt += 1;
            await sleep(500 * attempt);
          }
        }
        const batch = page.messages || [];
        if (!batch.length) break;
        for (const raw of batch) {
          const normalized = normalizeMessage(raw);
          if (!normalized.server_id || seen.has(normalized.server_id)) continue;
          seen.add(normalized.server_id);
          const time = Date.parse(normalized.msg_time || '');
          const older = !ignoreCursor && Number.isFinite(cursorTime) && Number.isFinite(time) && time < cursorTime;
          if (!ignoreCursor && cursor?.last_server_id && (normalized.server_id === cursor.last_server_id || older)) { reachedCursor = true; continue; }
          fresh.push({ raw, normalized });
        }
        pulled += batch.length;
        offset += batch.length;
        await writeJob({ stage: 'fetching', pulled });
        if (reachedCursor || !page.hasMore || batch.length < WECHAT_PAGE_SIZE) break;
        await sleep(PAGE_GAP_MS);
      }

      await writeJob({ stage: 'extracting' });
      if (fresh.length) await store.insertMessages(sourceId, fresh.map((item) => item.normalized));
      const settings = settingsOf(peek());
      const allowedTypes = configuredMessageTypes(peek(), source);
      const autoRecords = [];
      const queue = [];
      let matched = 0, skipped = 0, filtered = 0;
      for (const item of fresh) {
        let extracted;
        try { extracted = extractMessage(item.raw, { now: new Date(), allowedTypes }); }
        catch { skipped += 1; continue; }
        if (extracted.skipped?.startsWith('filtered:')) { filtered += 1; continue; }
        if (!extracted.candidates.length) { skipped += 1; continue; }
        for (const candidate of extracted.candidates) {
          matched += 1;
          if (candidate.direct || (Number(candidate.confidence) || 0) >= AUTO_INGEST_CONFIDENCE) autoRecords.push(candidateToPosting(candidate, settings));
          else queue.push(candidate);
        }
      }
      const ingested = autoRecords.length ? await store.ingestPostings(sourceId, autoRecords) : { imported: 0, updated: 0 };
      if (queue.length) {
        await store.saveCandidates(sourceId, queue.map((candidate) => {
          const { message_id, ...fields } = candidate;
          return { message_id, server_id: candidate.server_id, fields, raw_snippet: candidate.raw_snippet, confidence: candidate.confidence, reason: candidate.reason || '' };
        }));
      }
      const finishedAt = clock();
      const finished = {
        ...job, status: 'completed', stage: 'done', finished_at: finishedAt,
        pulled, matched, skipped, filtered, queued: queue.length, ingested: ingested.imported, updated: ingested.updated,
      };
      const newestFresh = fresh.reduce((newest, item) => {
        const time = Date.parse(item.normalized.msg_time || '');
        if (!newest) return item;
        const newestTime = Date.parse(newest.normalized.msg_time || '');
        return Number.isFinite(time) && (!Number.isFinite(newestTime) || time > newestTime) ? item : newest;
      }, null)?.normalized;
      const cursorNext = {
        last_server_id: newestFresh?.server_id || cursor?.last_server_id || '',
        last_msg_time: newestFresh?.msg_time || cursor?.last_msg_time || '',
        last_sync_at: finishedAt,
      };
      await store.updateSource(sourceId, { cursor: cursorNext, last_sync_at: finishedAt, last_job: finished });
      await writeJob(finished, true);
      return finished;
    } catch (error) {
      const cancelled = error.code === 'cancelled' || signal?.aborted;
      const failed = {
        ...job, status: cancelled ? 'cancelled' : 'failed', finished_at: clock(),
        error: cancelled ? '同步已取消，游标保留' : (error.message || '同步失败'),
      };
      try { await store.updateSource(sourceId, { last_job: failed }); } catch { /* 来源可能已删 */ }
      try { await writeJob(failed, true); } catch { /* 插件停用中 */ }
      return failed;
    }
  }

  // 每 60 秒看一次：清理 24 小时前的原文；有到期（默认 2 小时）且已连接的群就跑一次增量同步。
  const tick = async () => {
    const store = storeService();
    if (!store) return;
    try {
      await store.cleanupMessages(clock());
      if (wechatTask || smaTask) return;
      const sources = await store.listSources();
      const now = Date.now();
      const due = sources.find((source) => {
        if (source.adapter !== 'wechat-group' || !source.enabled) return false;
        const interval = parseScheduleMs(source.schedule);
        if (!interval) return false;
        const last = Date.parse(source.last_sync_at || '');
        return !Number.isFinite(last) || now - last >= interval;
      });
      if (!due) return;
      const status = await checkWechatStatus();
      if (!status.connected) return;
      wechatController = new AbortController();
      const controller = wechatController;
      const current = runWechatSync(due.id, { trigger: 'schedule', signal: controller.signal });
      wechatTask = current;
      try { await current; }
      finally { if (wechatTask === current) wechatTask = null; if (wechatController === controller) wechatController = null; }
    } catch (error) { ctx.log?.(`招聘定时任务出错：${error.message}`); }
  };
  if (typeof ctx.every === 'function') ctx.every(TICK_MS, tick);

  return {
    commands: {
      async 'postings.import'(input = {}) {
        let value = input.records;
        if (value === undefined) {
          const file = input.path || await ctx.services?.pickFile?.(['json']);
          if (!file) return { cancelled: true };
          if ((await stat(file)).size > 20 * 1024 * 1024) throw new Error('导入文件超过 20MB');
          value = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
        }
        const source = input.source === 'sma' ? 'sma' : 'wechat';
        const rows = rowsOf(value);
        const store = storeService();
        if (!store) {
          const normalized = rows.map((row) => normalize(row, source));
          return ctx.mutate((data, effects) => { const result = legacyUpsert(data, normalized); effects.emit('recruitment.changed', result); return result; });
        }
        if (source === 'sma') {
          const result = await store.ingestSma(rows);
          await ctx.mutate((data, effects) => { effects.emit('recruitment.changed', result); });
          return result;
        }
        const settings = settingsOf(peek());
        const records = [];
        for (const raw of rows) {
          const normalized = normalize(raw, 'wechat');
          const verdict = applyFilter({ image_only: normalized.image_only, is_recruitment: normalized.is_recruitment, degree_min: normalized.degree_min, major_requirement: normalized.major_requirement }, settings);
          records.push({
            message_id: string(raw.message_id ?? raw.id ?? normalized.id, 240), server_id: normalized.id,
            msg_time: normalized.full_date, company: normalized.company, position: normalized.position,
            degree_min: normalized.degree_min, major_requirement: normalized.major_requirement, location: normalized.location,
            apply_url: normalized.apply_url, raw_snippet: normalized.raw_snippet, image_url: normalized.image_url,
            filter_status: verdict.filter_status, filter_reason: verdict.filter_reason,
            extras: { source_url: normalized.source_url, source: 'json-import', is_key: normalized.is_key, evaluation: normalized.evaluation, image_only: normalized.image_only, is_recruitment: normalized.is_recruitment },
          });
        }
        const result = await store.ingestPostings('wechat:legacy', records);
        await ctx.mutate((data, effects) => { effects.emit('recruitment.changed', result); });
        return result;
      },
      async 'postings.status'(input = {}) {
        if (!statuses.includes(input.status)) throw new Error('投递状态无效');
        const store = storeService();
        if (store) return store.updatePostingStatus(input.id, input.status);
        return ctx.mutate((data) => {
          const row = data.postings?.find((posting) => posting.id === input.id);
          if (!row) throw new Error('招聘记录不存在');
          row.status = input.status; row.updated_at = clock(); return row;
        });
      },
      async 'postings.recover'(input = {}) {
        const store = storeService();
        if (store) return store.recoverPosting(input.id);
        return ctx.mutate((data) => {
          const row = data.postings?.find((posting) => posting.id === input.id);
          if (!row) throw new Error('招聘记录不存在');
          row.filter_status = 'kept'; row.filter_reason = '用户手动捞回'; row.user_overridden = true; return row;
        });
      },
      async 'postings.settings'(input = {}) {
        if (!Array.isArray(input.keepDegrees) || input.keepDegrees.some((degree) => !degrees.includes(degree))
          || !Array.isArray(input.majorWhitelist) || input.majorWhitelist.some((word) => typeof word !== 'string' || !word.trim() || word.length > 100)
          || input.majorWhitelist.length > 100) throw new Error('学历或专业过滤设置无效');
        const settings = { keepDegrees: [...new Set(input.keepDegrees)], majorWhitelist: [...new Set(input.majorWhitelist.map((word) => word.trim()))] };
        const store = storeService();
        if (!store) {
          return ctx.mutate((data) => {
            data.settings = settings;
            for (const row of data.postings || []) if (!row.user_overridden) Object.assign(row, applyFilter(row, settings));
            return data.settings;
          });
        }
        await ctx.mutate((data, effects) => { data.settings = settings; effects.emit('recruitment.changed', { settings: true }); });
        const refiltered = await store.refilterPostings((row) => applyFilter({
          image_only: row.filter_status === 'image_only' || !!row.extras?.image_only,
          is_recruitment: row.filter_status !== 'not_recruitment' && row.extras?.is_recruitment !== false,
          degree_min: row.degree_min || 'unlimited', major_requirement: row.major_requirement || '',
        }, settings));
        return { ...settings, ...refiltered };
      },
      async 'postings.open'(input = {}) {
        const store = storeService();
        const row = store ? await store.getPosting(input.id) : ctx.read().postings?.find((posting) => posting.id === input.id);
        if (!row) throw new Error('招聘记录不存在');
        const sourceUrl = row.extras?.source_url || row.source_url || '';
        const target = input.source ? (sourceUrl || row.apply_url) : (row.apply_url || sourceUrl);
        const url = new URL(target);
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只支持 HTTP 或 HTTPS 链接');
        if (!ctx.services?.openExternal) throw new Error('此环境不能打开链接');
        await ctx.services.openExternal(url.href);
        return { opened: url.href };
      },
      async 'sma.sync'(input = {}) {
        if (smaTask) {
          if (peek().job?.status === 'running') throw new Error('已有校招库同步任务');
          await smaTask;
        }
        smaController = new AbortController();
        const job = { id: randomUUID(), status: 'running', started_at: clock(), files_done: 0, rows: 0 };
        await ctx.mutate((data) => { data.job = job; });
        smaTask = runSmaSync(input).finally(() => { smaTask = null; smaController = null; });
        return job;
      },
      'sma.cancel': () => { smaController?.abort(); return { cancelled: !!smaTask }; },

      async 'sources.list'(input = {}) {
        const store = requireStore();
        return { sources: await store.listSources(), summary: await store.summary() };
      },
      async 'sources.add'(input = {}) {
        const store = requireStore();
        const roomId = String(input.roomId || '').trim();
        if (!/^[A-Za-z0-9_@.-]{3,120}$/.test(roomId) || !roomId.includes('@chatroom')) throw new Error('群 ID 格式不正确（应形如 123456@chatroom）');
        const name = String(input.name || '').trim().slice(0, 80) || roomId;
        const id = `wechat:${roomId}`;
        const config = { room_id: roomId };
        if (Array.isArray(input.messageTypes)) {
          const types = normalizeMessageTypes(input.messageTypes, []);
          if (!types.length || types.some((item) => !WECHAT_MESSAGE_TYPE_VALUES.includes(item))) throw new Error('消息类型筛选无效');
          config.message_types = types;
        }
        const source = await store.saveSource({
          id, name, kind: 'group', adapter: 'wechat-group', config,
          schema: WECHAT_SCHEMA, schedule: typeof input.schedule === 'string' ? input.schedule : DEFAULT_SCHEDULE,
        });
        await ctx.mutate((data, effects) => { effects.emit('recruitment.changed', { action: 'source.saved', source_id: id }); });
        return source;
      },
      async 'sources.update'(input = {}) {
        const store = requireStore();
        const patch = {};
        if (typeof input.name === 'string') patch.name = input.name;
        if (typeof input.enabled === 'boolean') patch.enabled = input.enabled;
        if (typeof input.schedule === 'string') {
          const value = input.schedule.trim();
          if (value && !/^(\d+)\s*[mh]$/i.test(value) && !/^off$/i.test(value)) throw new Error('定时间隔格式应为 30m、2h 或 off');
          patch.schedule = value;
        }
        if (Array.isArray(input.messageTypes)) {
          const types = normalizeMessageTypes(input.messageTypes, []);
          if (!types.length || types.some((item) => !WECHAT_MESSAGE_TYPE_VALUES.includes(item))) throw new Error('消息类型筛选无效');
          patch.config = { message_types: types };
        }
        const source = await store.updateSource(input.id, patch);
        await ctx.mutate((data, effects) => { effects.emit('recruitment.changed', { action: 'source.updated', source_id: input.id }); });
        return source;
      },
      async 'sources.remove'(input = {}) {
        const store = requireStore();
        const result = await store.removeSource(input.id);
        await ctx.mutate((data, effects) => { effects.emit('recruitment.changed', { action: 'source.removed', source_id: input.id }); });
        return result;
      },
      async 'wechat.config'(input = {}) {
        const nextUrl = input.url === undefined ? null : String(input.url || DEFAULT_WECHAT_MCP_URL).trim();
        if (nextUrl) {
          let parsed;
          try { parsed = new URL(nextUrl); } catch { throw new Error('MCP 地址格式不正确'); }
          if (!['http:', 'https:'].includes(parsed.protocol) || !LOOPBACK.has(parsed.hostname)) throw new Error('只允许填写本机地址（127.0.0.1 / localhost）');
        }
        let tokenValue;
        if (input.token !== undefined) {
          const token = String(input.token || '').trim();
          tokenValue = token && ctx.services?.secrets?.encrypt ? await ctx.services.secrets.encrypt(token) : token;
        }
        let messageTypes;
        if (input.messageTypes !== undefined) {
          const list = normalizeMessageTypes(input.messageTypes, []);
          if (!list.length || list.some((item) => !WECHAT_MESSAGE_TYPE_VALUES.includes(item))) throw new Error('消息类型筛选无效');
          messageTypes = list;
        }
        return ctx.mutate((data) => {
          data.wechat = { job: null, url: DEFAULT_WECHAT_MCP_URL, token_enc: '', account: '', ...(data.wechat || {}) };
          if (nextUrl) data.wechat.url = nextUrl;
          if (tokenValue !== undefined) data.wechat.token_enc = tokenValue;
          if (input.account !== undefined) data.wechat.account = String(input.account || '').trim().slice(0, 100);
          if (messageTypes !== undefined) data.wechat.message_types = messageTypes;
          return {
            url: data.wechat.url, has_token: !!data.wechat.token_enc, account: data.wechat.account,
            message_types: configuredMessageTypes({ wechat: data.wechat }, null),
          };
        });
      },
      async 'wechat.status'() {
        const status = await checkWechatStatus();
        return { ...status, message_types: configuredMessageTypes(peek(), null) };
      },
      async 'wechat.sessions'(input = {}) {
        const active = await activeWechatReader();
        if (!active.client) throw new Error(active.status.message || 'WeChatDataAnalysis 未连接');
        const result = await active.client.sessions(300);
        const query = String(input.query || '').trim().toLowerCase();
        const mapped = result.sessions.map((session) => {
          const username = String(session.username ?? session.userName ?? session.user_name ?? session.id ?? '').trim();
          const name = String(session.displayName ?? session.display_name ?? session.name ?? session.nickname ?? session.title ?? username).trim();
          return {
            username, name,
            last_time: session.lastTime ?? session.last_time ?? session.lastActiveAt ?? session.timestamp ?? null,
            is_group: username.includes('@chatroom') || session.isGroup === true || session.is_group === true,
            preview: String(session.lastMessage ?? session.last_message ?? session.preview ?? session.summary ?? '').slice(0, 120),
          };
        }).filter((item) => item.username && item.username !== 'wechat_team');
        const groups = mapped.filter((item) => item.is_group);
        const list = input.groupsOnly === false ? mapped : (groups.length ? groups : mapped);
        const filtered = query ? list.filter((item) => item.name.toLowerCase().includes(query) || item.username.toLowerCase().includes(query)) : list;
        return { sessions: filtered.slice(0, 200), total: list.length, connected: true, channel: active.kind };
      },
      async 'wechat.sync'(input = {}) {
        const sourceId = String(input.sourceId || '').trim();
        if (!sourceId) throw new Error('缺少来源 ID');
        if (wechatTask) throw new Error('已有微信群同步任务在运行，请稍候');
        wechatController = new AbortController();
        const controller = wechatController;
        const maxMessages = Math.min(Math.max(20, Number(input.maxMessages) || SYNC_MAX_MESSAGES), 500);
        const current = runWechatSync(sourceId, { trigger: input.trigger === 'schedule' ? 'schedule' : 'manual', maxMessages, signal: controller.signal });
        wechatTask = current;
        try { return await current; }
        finally { if (wechatTask === current) wechatTask = null; if (wechatController === controller) wechatController = null; }
      },
      'wechat.cancel': () => { wechatController?.abort(); return { cancelled: !!wechatTask }; },
      async 'wechat.messages'(input = {}) {
        const store = requireStore();
        const sourceId = String(input.sourceId || '').trim();
        const source = await store.getSource(sourceId);
        if (!source || source.adapter !== 'wechat-group') throw new Error('微信群来源不存在');
        let types;
        if (Array.isArray(input.types)) {
          types = normalizeMessageTypes(input.types, []);
          if (types.some((item) => !WECHAT_MESSAGE_TYPE_VALUES.includes(item))) throw new Error('消息类型筛选无效');
        } else {
          types = configuredMessageTypes(peek(), source);
        }
        const result = await store.listMessages(sourceId, { types, limit: input.limit, offset: input.offset });
        return {
          ...result, source_id: sourceId, types,
          message_types: WECHAT_MESSAGE_TYPES, default_types: DEFAULT_WECHAT_MESSAGE_TYPES,
        };
      },
      async 'candidates.list'(input = {}) {
        const store = requireStore();
        const candidates = await store.listCandidates({ sourceId: input.sourceId || undefined, status: input.status || 'pending', limit: input.limit || 100 });
        return { candidates, count: candidates.length };
      },
      async 'candidates.resolve'(input = {}) {
        const store = requireStore();
        const candidate = await store.getCandidate(input.id);
        if (!candidate) throw new Error('待确认条目不存在');
        if (candidate.status !== 'pending') throw new Error('这条候选已经处理过了');
        if (input.action === 'reject') {
          const result = await store.resolveCandidate(candidate.id, { action: 'reject' });
          await ctx.mutate((data, effects) => { effects.emit('recruitment.changed', { action: 'candidate.rejected', source_id: candidate.source_id }); });
          return result;
        }
        const patch = input.patch && typeof input.patch === 'object' ? input.patch : {};
        const merged = { ...candidate.fields, ...patch, message_id: candidate.message_id, server_id: candidate.fields.server_id || candidate.server_id };
        const settings = settingsOf(peek());
        const verdict = applyFilter({
          image_only: !!merged.image_only, is_recruitment: merged.is_recruitment !== false,
          degree_min: merged.degree_min || 'unlimited', major_requirement: merged.major_requirement || '',
        }, settings);
        const record = {
          ...merged, ...verdict,
          confidence: Number.isFinite(Number(input.confidence)) ? Number(input.confidence) : (candidate.confidence ?? merged.confidence ?? null),
          extras: { ...(merged.extras || {}), edited: Object.keys(patch).length > 0, source_url: merged.source_url || merged.apply_url || '' },
        };
        const result = await store.resolveCandidate(candidate.id, { action: 'confirm', record });
        await ctx.mutate((data, effects) => { effects.emit('recruitment.changed', { action: 'candidate.confirmed', source_id: candidate.source_id }); });
        return result;
      },
    },
    snapshot: () => ctx.read(),
    async shellSnapshot() {
      const data = peek() || {};
      const store = storeService();
      let counts = { total: 0, wechat: 0, sma: 0 };
      let confirm = 0;
      if (store) {
        try {
          const summary = await store.summary();
          counts = { total: summary.total, wechat: summary.wechat, sma: summary.sma };
          confirm = summary.confirm || 0;
        } catch { /* 数据库暂时不可用就给 0 */ }
      } else {
        const postings = Array.isArray(data.postings) ? data.postings : [];
        const sma = postings.filter((row) => row.source === 'sma').length;
        counts = { total: postings.length, wechat: postings.length - sma, sma };
      }
      return {
        version: data.version, settings: data.settings, cursor: data.cursor, job: data.job, counts, confirm,
        wechat: { job: data.wechat?.job || null, configured: !!data.wechat?.token_enc, url: data.wechat?.url || DEFAULT_WECHAT_MCP_URL },
      };
    },
    async stop() {
      smaController?.abort();
      wechatController?.abort();
      await Promise.allSettled([smaTask, wechatTask].filter(Boolean));
      if (ctx.services?.dataDir) await cleanupLocalSnapshots(ctx.services.dataDir);
    },
    async dispose() {
      if (ctx.services?.dataDir) await cleanupLocalSnapshots(ctx.services.dataDir);
    },
  };
}