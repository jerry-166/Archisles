import { randomUUID } from 'node:crypto';
import { fault } from './community-storage.js';

const live = new Set(['queued', 'running', 'cancelling']);
const terminal = new Set(['cancelled', 'completed', 'partial', 'failed', 'interrupted']);
const bad = () => fault('BAD_REQUEST', '插件提交的描述无效');
function text(value, limit = 100) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw bad();
  return value.trim();
}

export function targetFor(bundle, target) {
  if (!target || !bundle.manifest.pages.some((p) => p.id === target.pageId)) return null;
  const { pageId, recordId } = target;
  if (recordId != null && (typeof recordId !== 'string' || recordId.length > 128)) return null;
  return { pageId, recordId: recordId ?? null };
}

export function providerItems(bundle, result) {
  const output = [];
  const seen = new Set();
  for (const item of (Array.isArray(result?.items) ? result.items : []).slice(0, 20)) {
    const target = targetFor(bundle, item?.target);
    if (!target || typeof item.title !== 'string' || !item.title.trim()) continue;
    const key = JSON.stringify(target);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({ target, title: item.title.slice(0, 100), subtitle: typeof item.subtitle === 'string' ? item.subtitle.slice(0, 140) : '' });
    if (output.length === 5) break;
  }
  return output;
}

export function headerChange(method, params) {
  if (method === 'ui.describe') return { subtitle: text(params.subtitle, 120) };
  if (method === 'ui.setBadge') {
    if (!Number.isSafeInteger(params.value) || params.value < 0) throw bad();
    return { badge: params.value > 99 ? '99+' : String(params.value || '') };
  }
  if (method !== 'ui.setActions' || !Array.isArray(params.actions) || params.actions.length > 3) throw bad();
  const seen = new Set();
  const actions = params.actions.map((action) => {
    const id = text(action?.id, 64);
    if (seen.has(id) || !['normal', 'primary', 'danger'].includes(action.kind || 'normal')) throw bad();
    seen.add(id);
    return { id, label: text(action.label, 20), kind: action.kind || 'normal' };
  });
  return { actions };
}

export function createShellState(bundle, { notify, cancel, stop, changed, now = Date.now }) {
  const jobs = new Map();
  const timers = new Map();
  let period = [];
  let merged = '';
  let overflow = 0;
  function finish(id, state) {
    const job = jobs.get(id);
    if (!job || !live.has(job.state)) return;
    clearTimeout(timers.get(id));
    timers.delete(id);
    job.state = state;
    changed();
  }
  function report(params) {
    const id = text(params.id, 80);
    const job = jobs.get(id);
    if (job && terminal.has(job.state)) return false;
    const { state, cancelCommand, progress = 0 } = params;
    if ((!live.has(state) && !terminal.has(state)) || state === 'cancelling'
      || (state === 'cancelled' && job?.state !== 'cancelling')
      || !Number.isFinite(progress) || progress < 0 || progress > 100) throw bad();
    if (cancelCommand && !bundle.manifest.commands.includes(cancelCommand)) throw bad();
    if (!job && jobs.size >= 100) {
      const first = [...jobs.values()].find((j) => terminal.has(j.state));
      if (!first) throw bad();
      jobs.delete(first.id);
    }
    if (job?.state === 'cancelling' && live.has(state)) return false;
    const item = { id, state, label: text(params.label || job?.label), progress, detail: params.detail ? text(params.detail, 200) : '',
      cancelCommand: cancelCommand || job?.cancelCommand || null, at: job?.at || new Date(now()).toISOString() };
    jobs.set(id, item);
    if (terminal.has(state)) {
      clearTimeout(timers.get(id));
      timers.delete(id);
    }
    changed();
    return true;
  }
  return {
    jobs: () => [...jobs.values()],
    busy: () => [...jobs.values()].some((job) => live.has(job.state)),
    report,
    cancel(id) {
      const job = jobs.get(id);
      if (!job || !job.cancelCommand || !['running', 'queued'].includes(job.state)) throw bad();
      job.state = 'cancelling';
      changed();
      timers.set(id, setTimeout(() => {
        if (job.state === 'cancelling') { finish(id, 'interrupted'); stop(); }
      }, 10000));
      void Promise.resolve().then(() => cancel(job.cancelCommand, { id })).catch(() => {
        if (job.state === 'cancelling') { finish(id, 'interrupted'); stop(); }
      });
    },
    interrupt() { for (const id of jobs.keys()) finish(id, 'interrupted'); },
    push(params) {
      const time = now();
      period = period.filter((at) => time - at < 180000);
      let row;
      if (period.length >= 3) {
        if (!merged) merged = randomUUID();
        row = { id: merged, title: '还有 ' + (++overflow) + ' 条通知', body: '已合并频繁通知', target: null };
      } else {
        period.push(time);
        merged = '';
        overflow = 0;
        row = { id: randomUUID(), title: text(params.title), body: params.body ? text(params.body, 300) : '', target: targetFor(bundle, params.target) };
      }
      notify({ ...row, at: new Date(time).toISOString(), pluginId: bundle.id, sourceName: bundle.manifest.name, read: false });
      changed();
      return true;
    },
  };
}
