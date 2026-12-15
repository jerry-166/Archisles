import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCatalog, verifiedRelease } from '../core/store-catalog.js';
import { installPluginFromIndex, verifyInstalled } from '../core/plugin-store.js';
import { releaseKeys } from '../core/plugin-trust.js';

export function createStore({ host, window, pluginsDir, url, fetchImpl }) {
  const ledger = host.pluginLedger;
  let community;
  let busy = false;
  let approval;
  const catalog = createCatalog({ ledger, url, fetchImpl, async onBlocks(blocked) {
    community.block();
    await host.applyBlocks(blocked);
  } });
  const main = window.webContents;
  main.once('destroyed', () => approval?.finish(false));
  main.on('did-start-navigation', event => { if (event.isMainFrame && !event.isSameDocument) approval?.finish(false); });
  function confirm({ plugin, before, downgrade, approvals, prior, manifest }, rollback = false) {
    const token = randomUUID();
    const requests = approvals.map(({ request, fields, description }) => {
      const old = prior.find(a => a.request === request);
      const added = !old || fields?.some(field => !old.fields?.includes(field)) || old.description !== description;
      return { request, fields, description: description || manifest.purposes?.[request], added };
    });
    return new Promise(resolve => {
      const timer = setTimeout(() => approval?.finish(false), 120000);
      approval = { token, finish(value) { clearTimeout(timer); approval = null; resolve(value); } };
      main.send('store:approval', { token, transferredFrom: plugin.transferredFrom, id: plugin.id, publisher: plugin.publisherId, name: plugin.name,
        version: plugin.version, previous: before?.version, downgrade, requests, rollback });
    });
  }
  async function install({ pluginId, rollback }) {
    if (!releaseKeys.length || !ledger) throw new Error('当前版本未配置发行公钥或授权账本不可用');
    if (busy) throw new Error('另一项安装尚未完成');
    busy = true;
    try {
      const before = ledger.current(pluginId);
      let bundle;
      if (rollback) {
        const prior = ledger.previous(pluginId);
        if (!before || !prior || catalog.reason(prior)) throw new Error('没有可恢复的合规版本');
        verifiedRelease(ledger, prior);
        const directory = path.join(pluginsDir, '.versions', pluginId, prior.treeHash);
        const manifest = await verifyInstalled(directory, prior);
        if (!await confirm({ plugin: prior, before, downgrade: true, approvals: [], prior: [], manifest }, true)) throw new Error('已取消回退');
        if (prior.publisherId !== 'official') bundle = await community.checkCandidate(prior, directory);
        else await host.checkOfficial(prior, directory, manifest);
        if (catalog.reason(prior) || ledger.current(pluginId)?.sha256 !== before.sha256) throw new Error('当前安装状态已变更');
        ledger.rollback(pluginId);
        if (bundle) {
          community.register(bundle, prior, false);
          if (before.publisherId !== prior.publisherId) await community.clearPageStorage(bundle);
        }
        return { restart: !bundle, rollback: true };
      }
      const envelope = catalog.permit(pluginId);
      const item = envelope.payload.plugins.find(p => p.id === pluginId);
      const official = item.publisherId === 'official';
      await installPluginFromIndex({ envelope, pluginId, indexUrl: url, pluginsDir, ledger, fetchImpl,
        providers: community.providers(), confirm,
        async checkCandidate(manifest, directory) {
          if (official) await host.checkOfficial(item, directory, manifest);
          else bundle = await community.checkCandidate(item, directory);
        },
        beforeCommit() {
          if (catalog.permit(pluginId) !== envelope) throw new Error('索引已更新，请重新确认');
        },
      });
      if (bundle) {
        community.register(bundle, item, !before);
        if (before && before.publisherId !== item.publisherId) await community.clearPageStorage(bundle);
      }
      return { restart: official };
    } finally { busy = false; }
  }
  return {
    catalog,
    attach(value) { community = value; },
    async index() {
      const result = await catalog.refresh();
      return { ...result, plugins: result.plugins.map(p => ({ ...p,
        installedVersion: ledger.current(p.id)?.version, canRollback: !!ledger.previous(p.id) })) };
    },
    install,
    approve({ token, value }) {
      if (!approval || approval.token !== token) throw new Error('确认已过期');
      approval.finish(value === true);
      return true;
    },
  };
}
