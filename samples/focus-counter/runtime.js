const api = window.pluginRuntime;
let busy = false;
let timer;
api.start(async (command, payload) => {
  if (command === 'search.query') {
    const match = '专注计数'.includes(payload.query.trim());
    return { items: match ? [{ title: '专注计数', subtitle: '记录一次专注', target: { pageId: 'home', recordId: 'count' } }] : [] };
  }
  if (command === 'focus.cancel') {
    if (timer?.id !== payload.id) throw new Error('计时已结束');
    clearInterval(timer.handle);
    timer = null;
    return api.call('task.report', { id: payload.id, state: 'cancelled' });
  }
  if (command === 'focus.start') {
    if (timer) return false;
    const start = Date.now();
    const id = String(start);
    timer = { id };
    try {
      await api.call('task.report', { id, label: '专注 25 分钟', state: 'running', cancelCommand: 'focus.cancel' });
    } catch (error) { timer = null; throw error; }
    if (timer?.id !== id) return false;
    timer.handle = setInterval(async () => {
      const progress = Math.min(100, Math.floor((Date.now() - start) / 15000));
      if (progress === 100) {
        clearInterval(timer.handle);
        timer = null;
        await api.call('task.report', { id, state: 'completed', progress });
        await api.call('notify.push', { title: '专注结束', body: '记得休息一下', target: { pageId: 'home' } });
      } else await api.call('task.report', { id, state: 'running', progress });
    }, 15000);
    return true;
  }
  if (command !== 'focus.record' || busy) throw new Error('操作不可用');
  busy = true;
  try {
    const count = await api.call('storage.read', { key: 'count' });
    const value = (Number.isSafeInteger(count) && count >= 0 ? count : 0) + 1;
    await api.call('storage.mutate', { key: 'count', value });
    await api.call('log.write', { message: '专注次数已保存' });
    await api.call('notify.push', { title: '已记录一次专注', body: '累计 ' + value + ' 次', target: { pageId: 'home' } }).catch(() => {});
    return value;
  } finally { busy = false; }
});
