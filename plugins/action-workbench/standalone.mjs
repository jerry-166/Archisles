#!/usr/bin/env node
import path from 'node:path';
import os from 'node:os';
import { createStateStore } from '../../shared/state-store.js';
import { createPlugin } from './runtime.js';

// 插件独立入口：不加载 core、Electron、旧服务器或旧数据库。
// node standalone.mjs <数据目录> snapshot
// node standalone.mjs <数据目录> todo.create '{"name":"整理项目","priority":"P1"}'
const directory = path.resolve(process.argv[2] || path.join(os.homedir(), '.campus-action-standalone'));
const command = process.argv[3] || 'snapshot';
let store;
try {
  store = await createStateStore(directory);
  const plugin = await createPlugin({
    read: () => store.read().plugins['action-workbench']?.data,
    config: () => ({ notifyOnComplete: false }),
    async initialize(data) {
      if (store.read().plugins['action-workbench']?.data) return;
      await store.transaction((s) => { s.plugins['action-workbench'] = { enabled: true, config: { notifyOnComplete: false }, data }; });
    },
    mutate: (fn) => store.transaction((s) => fn(s.plugins['action-workbench'].data, { emit() {}, notify() {} })),
  });
  if (command !== 'snapshot' && !Object.hasOwn(plugin.commands, command)) throw new Error('未知命令');
  const result = command === 'snapshot' ? plugin.snapshot() : await plugin.commands[command](JSON.parse(process.argv[4] || '{}'));
  process.stdout.write(JSON.stringify(result ?? { ok: true }, null, 2) + '\n');
} catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
finally { await store?.close(); }
