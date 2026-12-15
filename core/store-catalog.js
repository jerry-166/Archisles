import { isDeepStrictEqual } from 'node:util';
import { releaseKeys, sha256, signingBytes, verifyBlocks, verifyIndex } from './plugin-trust.js';
import { fetchPluginIndex, readLimited, safeUrl } from './plugin-store.js';

const week = 7 * 86400000;
const stale = e => !e || Date.now() - Date.parse(e.generatedAt) > week;
function checkDate(e) {
  if (Date.parse(e.generatedAt) > Date.now() + 300000) throw new Error('发布时间异常');
}
export function verifiedRelease(ledger, item, keys = releaseKeys) {
  const proof = ledger.proof(item.sha256);
  const signed = verifyIndex(proof, keys).plugins.find(p => p.id === item.id);
  if (!isDeepStrictEqual(signed, item)) throw new Error('已安装版本与签名索引不一致');
  return signed;
}

export function createCatalog({ ledger, url, fetchImpl, keys = releaseKeys, onBlocks = async () => {} }) {
  let catalog, blocks, online = false, refreshing;
  function accept(channel, envelope) {
    const isBlocks = channel === 'blocked';
    const { sequence } = isBlocks ? verifyBlocks(envelope, keys) : verifyIndex(envelope, keys);
    checkDate(envelope);
    ledger.acceptIndex(channel, sequence, sha256(signingBytes(isBlocks ? 'blocked' : 'index', envelope)), envelope);
    if (isBlocks) blocks = envelope;
    else catalog = envelope;
  }
  if (ledger && keys.length) {
    for (const channel of ['blocked', 'store']) {
      try {
        const prior = ledger.cached(channel);
        if (prior) accept(channel, prior);
      } catch { /* 损坏、过期密钥和旧序号缓存都不能使用 */ }
    }
  }
  function reason(item) {
    if (!blocks) return '尚无有效封禁清单';
    return blocks.payload.blocked.find(x => x.id === item.id && (!x.sha256 || x.sha256 === item.sha256))?.reason || '';
  }
  function permit(id) {
    const item = catalog?.payload.plugins.find(row => row.id === id);
    if (!online || stale(catalog) || stale(blocks) || !item) throw new Error('请先刷新有效索引与封禁清单');
    const message = reason(item);
    if (message) throw new Error('已封禁，' + message);
    return catalog;
  }
  async function refresh() {
    online = false;
    if (!ledger || !keys.length) return { source: url, plugins: [], unavailable: !ledger ? '授权账本不可用' :
      '当前版本未配置发行公钥，商店暂不提供安装或更新。内置插件可在插件管理中离线恢复。' };
    const updateBlocks = async () => {
      const response = await fetchImpl(safeUrl('blocked.json', url), { redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error('封禁清单不可用');
      accept('blocked', JSON.parse((await readLimited(response, 512 * 1024)).toString('utf8')));
      await onBlocks(blocks.payload.blocked);
    };
    const results = await Promise.allSettled([
      updateBlocks(), fetchPluginIndex(url, { fetchImpl, keys }).then(({ envelope }) => accept('store', envelope)),
    ]);
    const valid = results.every(r => r.status === 'fulfilled');
    online = valid && !stale(blocks) && !stale(catalog);
    const warning = !valid ? '无法检查更新，连接或签名验证失败。仅展示上次有效缓存。' :
      !online ? '索引较旧或封禁清单已过期，已暂停安装和更新。' : '';
    const plugins = (catalog?.payload.plugins || []).map(p => ({ ...p, reason: reason(p), removed: ledger.removed(p.id) }));
    return { source: url, updatedAt: catalog?.generatedAt, online, warning, plugins };
  }
  return { reason, permit, refresh() { return refreshing ??= refresh().finally(() => { refreshing = null; }); } };
}
