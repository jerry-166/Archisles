const nonce = new URL(location.href).searchParams.get('nonce');
const pending = new Map();
const count = document.querySelector('#count');
const status = document.querySelector('#status');
const add = document.querySelector('#add');
const undo = document.querySelector('#undo');
let instanceId;
let sequence = 0;
let loaded = false;

function call(method, params) {
  return new Promise((resolve, reject) => {
    const id = String(++sequence);
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('操作超时，请重新打开页面核对结果')); }, 10500);
    pending.set(id, { resolve, reject, timer });
    parent.postMessage({ v: 1, t: 'call', id, instanceId, method, params }, '*');
  });
}

function show(value) {
  const books = Array.isArray(value) ? value.length : 0;
  count.textContent = String(books);
  add.disabled = undo.disabled = false;
  undo.disabled = books === 0;
  if (!loaded) {
    loaded = true;
    status.textContent = books ? '关闭页面后仍会记住结果' : '还没有记录，点「加一本」开始';
  }
  return books;
}

async function run(command, message) {
  add.disabled = undo.disabled = true;
  try {
    const books = show(await call('command.query', { command }));
    void call('ui.setBadge', { value: books }).catch(() => {});
    void call('ui.toast', { message }).catch(() => {});
    status.textContent = '关闭页面后仍会记住结果';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    add.disabled = false;
    undo.disabled = Number(count.textContent) === 0;
  }
}

add.onclick = () => run('reading.add', '已加一本');
undo.onclick = () => run('reading.undo', '已撤销上一次');

window.addEventListener('message', ({ source, data }) => {
  if (source !== parent || data?.v !== 1) return;
  if (data.t === 'init' && !instanceId && data.nonce === nonce) {
    instanceId = data.instanceId;
    document.documentElement.dataset.theme = data.colorScheme;
    void call('ui.describe', { subtitle: '本地插件示例 · 记录只保存在这台设备上' });
    void call('storage.get', { key: 'reading' }).then(show).catch((error) => {
      loaded = true;
      status.textContent = error.message;
    });
  }
  if (!instanceId || data.instanceId !== instanceId) return;
  if (data.t === 'event' && data.name === 'theme.changed') document.documentElement.dataset.theme = data.data.colorScheme;
  if (data.t === 'result' && pending.has(data.id)) {
    const item = pending.get(data.id);
    pending.delete(data.id);
    clearTimeout(item.timer);
    if (data.ok) item.resolve(data.data);
    else item.reject(new Error(data.error.message));
  }
});
parent.postMessage({ v: 1, t: 'ready', nonce }, '*');