import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { sha256 } from './plugin-trust.js';
import { checkPath, validateManifest } from './contract.js';

const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.gif': 'image/gif',
  '.woff2': 'font/woff2', '.woff': 'font/woff',
};
const policy = [
  "default-src 'none'", "script-src 'self' plugin:", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:",
  "font-src 'self'", "connect-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'",
  "frame-src 'none'", "worker-src 'none'",
].join('; ');

export function readCommunityBundle(directory, publisherId, expectedTreeHash) {
  const entries = [];
  let descriptor;
  const files = new Map();
  let bytes = 0;
  function read(folder) {
    for (const item of readdirSync(path.join(directory, folder), { withFileTypes: true })) {
      const relative = checkPath(folder ? folder + '/' + item.name : item.name);
      if (item.isSymbolicLink()) throw new Error('禁止使用链接');
      if (item.isDirectory()) { read(relative); continue; }
      if (!item.isFile() || relative === 'runtime.html') throw new Error('插件文件类型或名称无效');
      const type = types[path.extname(relative).toLowerCase()];
      const body = readFileSync(path.join(directory, relative));
      if (relative === 'manifest.json') descriptor = body;
      entries.push([relative, sha256(body)]);
      bytes += body.length;
      if (bytes > 60 * 1024 * 1024 || entries.length > 300) throw new Error('插件静态资源超限');
      if (type) files.set(relative, { body, type });
    }
  }
  read('');
  // 核验实际提供给浏览器的同一份字节，避免校验完成后重新从目录读入其他内容。
  const digest = sha256(JSON.stringify(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
  if (expectedTreeHash && digest !== expectedTreeHash) throw new Error('文件校验失败，已阻止加载');
  const manifest = validateManifest(JSON.parse(descriptor.toString('utf8')), directory);
  if (manifest.apiVersion !== 2 || !files.has(manifest.runtime)) throw new Error('社区容器只支持 v2');
  const { id, runtime } = manifest;
  // 请求时只在已读入的资源表内查找，URL 不参与文件系统寻址。
  return { id, publisherId, manifest, files, directory, treeHash: digest, origin: 'plugin://' + id,
    startup: Buffer.from('<!doctype html><meta charset="utf-8"><script type="module" src="/'
      + runtime.split('/').map(encodeURIComponent).join('/') + '"></script>') };
}

export function resourceResponse(bundle, role, request) {
  const deny = () => new Response(null, { status: 403 });
  if (!bundle || request.method !== 'GET') return deny();
  try {
    const url = new URL(request.url);
    if (url.protocol !== 'plugin:' || url.host !== bundle.id || url.username || url.password) return deny();
    const name = checkPath(decodeURIComponent(url.pathname.slice(1)));
    const runtime = role === 'runtime';
    const file = runtime && name === 'runtime.html' ? { body: bundle.startup, type: types['.html'] } : bundle.files.get(name);
    if (!file || (!runtime && name === bundle.manifest.runtime)) return deny();
    if (file.type === types['.html'] && (runtime ? name !== 'runtime.html' : !bundle.manifest.pages.some((p) => p.entry === name))) return deny();
    return new Response(file.body, { headers: {
      'Content-Type': file.type, 'Content-Security-Policy': policy, 'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()',
    } });
  } catch { return deny(); }
}
