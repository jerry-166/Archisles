import { generateKeyPairSync, sign } from 'node:crypto';
import { signingBytes, sha256 } from '../core/plugin-trust.js';
import { zipSync } from 'fflate';

export function storeFixture() {
  const pairs = new Map(['index','blocked','package'].map(key => [key, generateKeyPairSync('ed25519')]));
  const keys = [...pairs].map(([purpose, key]) => ({ purpose, keyId: 'local-' + purpose, publicKey: key.publicKey,
    from: '2020-01-01', until: '2100-01-01' }));
  function signed(purpose, payload, time = Date.now()) {
    const e = { version: 2, generatedAt: new Date(time).toISOString(), keyId: 'local-' + purpose, payload };
    return { ...e, signature: sign(null, signingBytes(purpose, e), pairs.get(purpose).privateKey).toString('base64') };
  }
  const fixture = {
    keys, signed, offline: false,
    update(sequence, version, { broken = false, blocked = [], time, listed = true, dataVersion = 1 } = {}) {
      const id = 'example-timer';
      const manifest = { apiVersion: 2, id, version, dataVersion, name: '练习计数', runtime: 'runtime.js',
        pages: [{ id: 'home', placement: 'nav', title: '练习计数', entry: 'ui/index.html' }],
        commands: ['counter.add'], permissions: version === '1.0.0' ? [] : ['ui.toast'],
        grants: ['data.read:mail-workflow/company.summary'] };
      const files = {
        'manifest.json': Buffer.from(JSON.stringify(manifest)),
        'runtime.js': Buffer.from(broken ? `const codes = [];
          for (const [method, params] of [
            ['storage.read', {key:'count'}], ['storage.mutate', {key:'count',value:42}],
            ['notify.push', {}], ['task.report', {}]
          ]) {
            try { await pluginRuntime.call(method, params); codes.push('allowed'); }
            catch (error) { codes.push(error.message.split(' ')[0]); }
          }
          console.log('trial-results:' + codes.join(','));
          throw new Error("不兼容");` :
          `pluginRuntime.start(async () => {
            const count = (await pluginRuntime.call('storage.read', {key:'count'}) || 0) + 1;
            await pluginRuntime.call('storage.mutate', {key:'count', value:count});
            return count;
          });`),
        'ui/index.html': Buffer.from('<!doctype html><meta charset="utf-8"><button id="add">记录</button><output></output><div id="grant"></div><script src="app.js"></script>'),
        'ui/app.js': Buffer.from(`const nonce = new URL(location.href).searchParams.get('nonce');
          let instanceId, n = 0;
          function send(method,params) { parent.postMessage({t:'call',v:1,instanceId,id:String(++n),method,params}, '*'); }
          add.onclick = () => send('command.query', {command:'counter.add'});
          onmessage = ({data}) => {
            if (data.t === 'init') {
              instanceId = data.instanceId;
              send('storage.get', {key:'count'});
              send('data.read', {providerId:'mail-workflow',export:'company.summary'});
            } else if (data.t === 'result') {
              if (data.id === '2') document.querySelector('#grant').textContent = data.ok ? '可读' : data.error.code;
              else document.querySelector('output').textContent = '${version} / ' + (data.data ?? 0);
            }
          };
          parent.postMessage({v:1,t:'ready',nonce}, '*');`),
      };
      this.bytes = Buffer.from(zipSync(files, { mtime: new Date(2020, 0, 1) }));
      const treeHash = sha256(JSON.stringify(Object.keys(files).sort().map(key => [key, sha256(files[key])])));
      this.item = { id, version, name: manifest.name, publisherId: 'workshop', permissions: manifest.permissions, grants: manifest.grants,
        package: 'packages/timer.zip', sha256: sha256(this.bytes), treeHash };
      this.index = signed('index', { sequence, plugins: listed ? [this.item] : [] }, time);
      this.blocks = signed('blocked', { sequence, blocked }, time);
    },
    official(sequence, base) {
      const { ui, ...manifest } = base;
      manifest.apiVersion = 2;
      manifest.version = '1.1.0';
      manifest.runtime = 'runtime.mjs';
      manifest.pages = manifest.pages.map(row => ({ ...row, placement: 'nav' }));
      manifest.permissions = ['ui.toast'];
      const files = {
        'manifest.json': Buffer.from(JSON.stringify(manifest)),
        'runtime.mjs': Buffer.from(`export function createPlugin() {
          const commands = Object.fromEntries(${JSON.stringify(manifest.commands)}.map(c => [c, () => 'v1.1.0']));
          return { commands, snapshot: () => ({ effects: [], selected: {}, installed: true }) };
        }`),
      };
      this.bytes = Buffer.from(zipSync(files, { mtime: new Date(2020, 0, 1) }));
      const treeHash = sha256(JSON.stringify(Object.keys(files).sort().map(key => [key, sha256(files[key])])));
      this.item = { id: manifest.id, version: manifest.version, name: manifest.name, publisherId: 'official',
        package: 'packages/timer.zip', sha256: sha256(this.bytes), treeHash, keyId: 'local-package' };
      this.item.signature = sign(null, signingBytes('package', this.item), pairs.get('package').privateKey).toString('base64');
      this.index = signed('index', { sequence, plugins: [this.item] });
      this.blocks = signed('blocked', { sequence, blocked: [] });
    },
    response(url) {
      const route = new URL(url).pathname;
      return this.offline ? null : route === '/index.json' ? JSON.stringify(this.index) :
        route === '/blocked.json' ? JSON.stringify(this.blocks) : route === '/packages/timer.zip' ? this.bytes : null;
    },
  };
  fixture.update(1, '1.0.0');
  return fixture;
}
