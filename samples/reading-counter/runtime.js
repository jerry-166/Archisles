const api = window.pluginRuntime;

api.start(async (command) => {
  if (command !== 'reading.add' && command !== 'reading.undo') throw new Error('不支持的命令');
  const stored = await api.call('storage.read', { key: 'reading' });
  const history = Array.isArray(stored) ? stored.filter((item) => typeof item === 'string').slice(-200) : [];
  if (command === 'reading.add') history.push(new Date().toISOString());
  else if (!history.length) throw new Error('还没有可以撤销的记录');
  else history.pop();
  await api.call('storage.mutate', { key: 'reading', value: history });
  await api.call('log.write', { message: command === 'reading.add' ? '已记录一本' : '已撤销上一次' });
  return history;
});