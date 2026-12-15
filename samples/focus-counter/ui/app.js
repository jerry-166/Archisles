const nonce = new URL(location.href).searchParams.get('nonce');
const pending = new Map();
const count = document.querySelector('#count');
const status = document.querySelector('#status');
const add = document.querySelector('#add');
const clear = document.querySelector('#clear');
let instanceId;
let sequence = 0;

function call(method, params) {
  return new Promise((resolve, reject) => {
    const id = String(++sequence);
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('操作超时，请重新打开页面核对结果')); }, 10500);
    pending.set(id, { resolve, reject, timer });
    parent.postMessage({ v: 1, t: 'call', id, instanceId, method, params }, '*');
  });
}

async function run(action) {
  add.disabled = clear.disabled = true;
  try {
    const value = await action();
    count.textContent = String(value ?? 0);
    void call('ui.setBadge', { value: Number(count.textContent) }).catch(() => {});
    status.textContent = '关闭页面后保留记录';
  } catch (error) { status.textContent = error.message; }
  finally { add.disabled = false; clear.disabled = !Number(count.textContent); }
}

add.onclick = () => run(async () => {
  const value = await call('command.query', { command: 'focus.record' });
  call('ui.toast', { message: '记录已保存' }).catch(() => {});
  return value;
});
clear.onclick = () => run(async () => {
  if (!await call('ui.confirm', { message: '清除全部专注计数？此操作无法撤销。' })) return count.textContent;
  await call('storage.remove', { key: 'count' });
  return 0;
});

window.addEventListener('message', ({ source, data }) => {
  if (source !== parent || data?.v !== 1) return;
  if (data.t === 'init' && !instanceId && data.nonce === nonce) {
    instanceId = data.instanceId;
    document.documentElement.dataset.theme = data.colorScheme;
    void call('ui.describe', { subtitle: '本地示例 · 可在后台任务中取消专注计时' });
    void call('ui.setActions', { actions: [{ id: 'timer', label: '专注 25 分钟', kind: 'primary' }] });
    if (data.page?.recordId === 'count') count.setAttribute('aria-live', 'polite');
    void run(() => call('storage.get', { key: 'count' }));
  }
  if (!instanceId || data.instanceId !== instanceId) return;
  if (data.t === 'event' && data.name === 'theme.changed') document.documentElement.dataset.theme = data.data.colorScheme;
  if (data.t === 'event' && data.name === 'actions.clicked' && data.data.id === 'timer') {
    call('command.query', { command: 'focus.start' }).then((ok) => {
      status.textContent = ok ? '已开始，可在后台任务中取消' : '正在专注中';
    }).catch((error) => { status.textContent = error.message; });
  }
  if (data.t === 'result' && pending.has(data.id)) {
    const item = pending.get(data.id);
    pending.delete(data.id);
    clearTimeout(item.timer);
    if (data.ok) item.resolve(data.data);
    else item.reject(new Error(data.error.message));
  }
});
parent.postMessage({ v: 1, t: 'ready', nonce }, '*');
