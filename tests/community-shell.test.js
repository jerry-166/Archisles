import test from 'node:test';
import assert from 'node:assert/strict';
import { createShellState, headerChange, providerItems } from '../core/community-shell.js';

const bundle = { id: 'sample', manifest: { name: '样例', pages: [{ id: 'home' }], commands: ['timer.cancel'] } };
test('搜索只保留本插件已登记目标和文本，去重后最多五条', () => {
  const item = { title: '结果', target: { pageId: 'home', pluginId: 'other' } };
  const items = [{ ...item, target: { pageId: 'missing' } }, item, item, ...Array.from({ length: 10 }, (_, i) =>
    ({ ...item, target: { pageId: 'home', recordId: String(i) } }))];
  const result = providerItems(bundle, { items });
  assert.equal(result.length, 5);
  assert.deepEqual(result[0].target, { pageId: 'home', recordId: null });
  assert.equal(result[1].target.recordId, '0');
});
test('页头拒绝重复按钮和无效数量，徽标折叠', () => {
  const action = { id: 'retry', label: '重试', kind: 'danger' };
  assert.throws(() => headerChange('ui.setActions', { actions: [action, action] }));
  assert.throws(() => headerChange('ui.setActions', { actions: Array(4).fill(action) }));
  assert.equal(headerChange('ui.setBadge', { value: 101 }).badge, '99+');
});
test('通知目标未登记时降级，三分钟窗口内溢出合并', () => {
  const inbox = new Map();
  let time = 0;
  const shell = createShellState(bundle, { notify: n => inbox.set(n.id, n), now: () => time, changed() {} });
  const send = () => shell.push({ title: '记录', target: { pageId: 'inbox' } });
  for (let i = 0; i < 7; i++) send();
  assert.equal(inbox.size, 4);
  assert.equal([...inbox.values()][0].target, null);
  assert.equal([...inbox.values()].at(-1).title, '还有 4 条通知');
  time += 180001;
  send();
  assert.equal(inbox.size, 5);
});
test('只有用户取消后允许确认，终态不回退，崩溃中断在途工作', async () => {
  const shell = createShellState(bundle, { cancel: (_, { id }) => shell.report({ id, state: 'cancelled' }), changed() {} });
  const job = { id: 'a', label: '计时', state: 'running', cancelCommand: 'timer.cancel' };
  shell.report(job);
  assert.throws(() => shell.report({ id: 'a', state: 'cancelled' }));
  shell.cancel('a');
  assert.equal(shell.jobs()[0].state, 'cancelling');
  await Promise.resolve();
  assert.equal(shell.jobs()[0].state, 'cancelled');
  assert.equal(shell.report(job), false);
  shell.report({ ...job, id: 'b' });
  shell.interrupt();
  assert.equal(shell.jobs()[1].state, 'interrupted');
  assert.equal(shell.busy(), false);
});
