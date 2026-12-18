const nonce = new URL(location.href).searchParams.get('nonce');
const pending = new Map();
const locked = document.querySelector('#locked');
const workspace = document.querySelector('#workspace');
const queueRoot = document.querySelector('#queue');
const detailRoot = document.querySelector('#detail');
const errorRoot = document.querySelector('#error');
const syncNote = document.querySelector('#sync-note');
const statusFilter = document.querySelector('#status-filter');
let instanceId;
let sequence = 0;
let queue = [];
let selectedId = null;
let detail = null;
let busy = false;

const STATUS = {
  pending_review: ['待审核', 'amber'],
  reviewing: ['审核中', 'blue'],
  needs_changes: ['需修改', 'amber'],
  rejected: ['已拒绝', 'red'],
  approved_pending_release: ['已通过，待发布', 'green'],
  withdrawn: ['已撤回', ''],
};

function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = String(++sequence);
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('操作超时，请刷新后核对结果')); }, 10500);
    pending.set(id, { resolve, reject, timer });
    parent.postMessage({ v: 1, t: 'call', id, instanceId, method, params }, '*');
  });
}

function node(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') element.className = value;
    else if (key.startsWith('on') && typeof value === 'function') element.addEventListener(key.slice(2), value);
    else if (value === true) element.setAttribute(key, '');
    else if (value !== false && value !== undefined && value !== null) element.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

function tag(text, tone = '') {
  return node('span', { class: 'tag ' + tone }, text);
}

function setError(message = '') {
  errorRoot.hidden = !message;
  errorRoot.textContent = message;
  errorRoot.classList.toggle('error', !!message);
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function duration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

function renderQueue() {
  queueRoot.replaceChildren();
  if (!queue.length) {
    queueRoot.append(node('div', { class: 'empty' }, '当前筛选下没有投稿。作者提交后会出现在这里。'));
    return;
  }
  for (const item of queue) {
    const [label, tone] = STATUS[item.status] || [item.statusText || item.status, ''];
    const row = node('button', {
      class: 'row' + (item.id === selectedId ? ' active' : ''), type: 'button',
      onclick: () => selectSubmission(item.id),
    },
    node('div', { class: 'row-head' },
      node('span', { class: 'row-title' }, `${item.name} · v${item.version}`),
      tag(label, tone)),
    node('div', { class: 'row-meta' },
      `${item.id} · ${item.pluginId} · 第 ${item.revision} 轮 · 等待 ${duration(item.waitingMs)}${item.claimedBy ? ' · 领取人 ' + item.claimedBy : ''}`));
    queueRoot.append(row);
  }
}

async function refreshQueue(keepDetail = true) {
  setError();
  try {
    if (!syncNote.dataset.synced) {
      const synced = await call('review.sync');
      syncNote.textContent = `${synced.note} · ${formatTime(synced.syncedAt)}`;
      syncNote.dataset.synced = '1';
    }
    const status = statusFilter.value;
    queue = await call('review.queue', status ? { status } : {});
    renderQueue();
    if (keepDetail && selectedId) await selectSubmission(selectedId, true);
  } catch (error) {
    if (error.code === 'FORBIDDEN') showLocked(error.message);
    else setError(error.message);
  }
}

function showLocked(message) {
  workspace.hidden = true;
  locked.hidden = false;
  if (message) document.querySelector('#locked-note').textContent = message + ' 请在「设置 → 插件商店 → 我的投稿 → 本地审核模式」开启后刷新。';
}

function kv(label, value) {
  return node('div', { class: 'kv' }, node('b', {}, label), value || '—');
}

function renderDetail() {
  detailRoot.replaceChildren();
  if (!detail) { detailRoot.hidden = true; return; }
  const item = detail;
  const [label, tone] = STATUS[item.status] || [item.statusText || item.status, ''];
  const head = node('div', { class: 'row-head' },
    node('h2', {}, `${item.name} · v${item.version}`),
    tag(label, tone));
  const meta = node('div', { class: 'detail-grid' },
    kv('申请编号', item.id), kv('插件 ID', item.pluginId), kv('发布者', item.publisherId),
    kv('通道', item.channel === 'page' ? '页面投稿（本地模拟）' : item.channel),
    kv('当前修订', `第 ${item.revision} 轮`), kv('领取人', item.claimedBy || '未领取'),
    kv('提交时间', formatTime(item.submittedAt)), kv('最近更新', formatTime(item.updatedAt)));
  const panels = [];
  const checks = item.latestCheck || [];
  panels.push(node('div', { class: 'panel' },
    node('h3', {}, '自动检查'),
    node('ul', { class: 'plain' }, checks.map((check) => node('li', {}, `${check.label}：${check.status === 'pass' ? '通过' : '未通过'} · ${check.note || ''}`)))));
  const publicData = item.publicData || {};
  panels.push(node('div', { class: 'panel' },
    node('h3', {}, '公开内容'),
    node('ul', { class: 'plain' },
      node('li', {}, `署名：${item.author || '—'}`),
      node('li', {}, `摘要：${item.description || '—'}`),
      node('li', {}, `权限：${(item.permissionRows || []).map((row) => `${row.name}（${row.purpose}）`).join('、') || '无'}`),
      node('li', {}, `授权：${(item.grantRows || []).map((row) => `${row.name}（${row.purpose}）`).join('、') || '无'}`)),
    item.releaseNotes ? node('div', {}, node('h3', {}, '更新日志'), node('div', { class: 'pre' }, item.releaseNotes)) : null,
    item.publicNote ? node('div', {}, node('h3', {}, '公开说明'), node('div', { class: 'pre' }, item.publicNote)) : null,
    publicData.readmeExcerpt ? node('div', {}, node('h3', {}, 'README 摘要'), node('div', { class: 'pre' }, publicData.readmeExcerpt)) : null));
  if (item.private) {
    panels.push(node('div', { class: 'panel' },
      node('h3', {}, '仅授权维护者可见'),
      node('ul', { class: 'plain' },
        node('li', {}, `验证邮箱：${item.private.emailMasked || '—'}（${item.private.verification || 'verified'}）`),
        node('li', {}, `作者私密测试说明：${item.private.privateNotes || '未填写'}`)),
      (item.internal || []).length ? node('div', {},
        node('h3', {}, '前轮内部备注'),
        node('div', { class: 'pre' }, item.internal.map((note) => `第 ${note.revision} 轮 · ${note.action} · ${note.reviewer}：${note.note}`).join('\n'))) : null));
  }
  if ((item.decisions || []).length) {
    panels.push(node('div', { class: 'panel' },
      node('h3', {}, '历史决定'),
      node('div', { class: 'pre' }, item.decisions.map((row) => `第 ${row.revision} 轮 · ${row.action} · ${formatTime(row.at)}${row.publicReason ? '\n对外原因：' + row.publicReason : ''}`).join('\n\n'))));
  }
  if ((item.tests || []).length) {
    panels.push(node('div', { class: 'panel' },
      node('h3', {}, '隔离实测记录'),
      node('div', { class: 'pre' }, item.tests.map((row) => `第 ${row.revision} 轮 · ${row.result === 'pass' ? '通过' : '失败'} · ${row.reviewer} · ${formatTime(row.at)}\n${row.note}`).join('\n\n'))));
  }

  const actions = [];
  if (item.status === 'pending_review') {
    actions.push(node('button', {
      class: 'primary', type: 'button', disabled: busy,
      onclick: () => act(() => call('review.claim', { id: item.id, revision: item.revision }), '已领取当前修订'),
    }, '领取当前修订'));
  }
  if (item.status === 'reviewing' && item.claimedBy === 'local-maintainer') {
    const reasonInput = node('textarea', { placeholder: '作者可见的修改建议或拒绝原因', maxlength: '2000' });
    const internalInput = node('textarea', { placeholder: '仅维护者可见的内部备注（可选）', maxlength: '2000' });
    const testResult = node('select', {},
      node('option', { value: 'pass' }, '隔离实测通过'),
      node('option', { value: 'fail' }, '隔离实测失败'));
    const testNote = node('textarea', { placeholder: '记录实际测试步骤与结果，例如：点两次加一，再撤销，重开仍为 1', maxlength: '2000' });
    panels.push(node('div', { class: 'panel' },
      node('h3', {}, '隔离实测'),
      node('label', { class: 'field' }, '结果', testResult),
      node('label', { class: 'field' }, '实测记录', testNote),
      node('div', { class: 'actions' },
        node('button', {
          type: 'button', disabled: busy,
          onclick: () => act(() => call('review.recordTest', {
            id: item.id, revision: item.revision, result: testResult.value, note: testNote.value,
          }), '已记录实测'),
        }, '记录实测'),
        node('button', {
          type: 'button', disabled: busy,
          onclick: () => act(() => call('review.release', { id: item.id, revision: item.revision }), '已释放回队列'),
        }, '释放回队列'))));
    panels.push(node('div', { class: 'panel' },
      node('h3', {}, '人工决定'),
      node('label', { class: 'field' }, '对外原因（需修改或拒绝时必填）', reasonInput),
      node('label', { class: 'field' }, '内部备注（不写入作者可见记录）', internalInput),
      node('div', { class: 'actions' },
        node('button', {
          type: 'button', disabled: busy,
          onclick: () => act(() => call('review.decide', {
            id: item.id, revision: item.revision, action: 'needs_changes',
            publicReason: reasonInput.value, internalNote: internalInput.value,
          }), '已提交：需修改'),
        }, '需修改'),
        node('button', {
          class: 'danger', type: 'button', disabled: busy,
          onclick: () => act(() => call('review.decide', {
            id: item.id, revision: item.revision, action: 'reject',
            publicReason: reasonInput.value, internalNote: internalInput.value,
          }), '已提交：拒绝'),
        }, '拒绝'),
        node('span', { class: 'spacer' }),
        node('button', {
          class: 'primary', type: 'button', disabled: busy,
          onclick: () => act(() => call('review.decide', {
            id: item.id, revision: item.revision, action: 'approve',
            publicReason: reasonInput.value, internalNote: internalInput.value,
          }), '已通过，等待独立发布复核'),
        }, '通过，待发布'))));
  }
  if (actions.length) panels.unshift(node('div', { class: 'panel' }, node('div', { class: 'actions' }, actions)));
  detailRoot.append(head, meta, ...panels);
  detailRoot.hidden = false;
}

async function selectSubmission(id, silent = false) {
  selectedId = id;
  try {
    detail = await call('review.detail', { id });
    renderQueue();
    renderDetail();
    setError(silent ? '' : '');
  } catch (error) {
    if (error.code === 'FORBIDDEN') showLocked(error.message);
    else setError(error.message);
  }
}

async function act(work, message) {
  if (busy) return;
  busy = true;
  renderDetail();
  try {
    await work();
    await refreshQueue(false);
    if (selectedId) await selectSubmission(selectedId, true);
    void call('ui.toast', { message }).catch(() => {});
  } catch (error) {
    if (error.code === 'FORBIDDEN') showLocked(error.message);
    else setError(error.message);
  } finally {
    busy = false;
    renderDetail();
  }
}

statusFilter.addEventListener('change', () => { void refreshQueue(); });

window.addEventListener('message', ({ source, data }) => {
  if (source !== parent || data?.v !== 1) return;
  if (data.t === 'init' && !instanceId && data.nonce === nonce) {
    instanceId = data.instanceId;
    document.documentElement.dataset.theme = data.colorScheme;
    locked.hidden = true;
    workspace.hidden = false;
    void call('ui.describe', { subtitle: '本地模拟审核 · 只读取本机收件目录，不连接 GitHub' });
    void call('ui.setActions', { actions: [{ id: 'refresh', label: '刷新队列' }] });
    void refreshQueue();
  }
  if (!instanceId || data.instanceId !== instanceId) return;
  if (data.t === 'event' && data.name === 'theme.changed') document.documentElement.dataset.theme = data.data.colorScheme;
  if (data.t === 'event' && data.name === 'actions.clicked' && data.data.id === 'refresh') {
    syncNote.dataset.synced = '';
    void refreshQueue();
  }
  if (data.t === 'result' && pending.has(data.id)) {
    const item = pending.get(data.id);
    pending.delete(data.id);
    clearTimeout(item.timer);
    if (data.ok) item.resolve(data.data);
    else item.reject(Object.assign(new Error(data.error.message), { code: data.error.code }));
  }
});
parent.postMessage({ v: 1, t: 'ready', nonce }, '*');