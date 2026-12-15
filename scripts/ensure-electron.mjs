import { readFile, writeFile, mkdir, stat, rename, unlink } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const execute = promisify(execFile);
export async function ensureElectron() {
  const packageDir = path.join(root, 'node_modules', 'electron');
  const { version } = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));
  const dist = path.join(packageDir, 'dist');
  const executable = path.join(dist, 'electron.exe');
  const cache = path.join(root, 'artifacts');
  const filename = `electron-v${version}-win32-x64.zip`;
  const zip = path.join(cache, filename);
  const expected = JSON.parse(await readFile(path.join(packageDir, 'checksums.json'), 'utf8'))[filename];
  const matches = async (file) => {
    try { const hash = createHash('sha256'); await pipeline(createReadStream(file), hash); return !!expected && hash.digest('hex') === expected; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('当前安装脚本用于 Windows x64');
  const installed = await stat(executable).then(() => true).catch(() => false);
  if (installed && (await readFile(path.join(dist, 'version'), 'utf8')).trim().replace(/^v/, '') === version) return { executable, cache, zip };
  await mkdir(cache, { recursive: true });
  if (!(await matches(zip))) {
    const sources = [
      `https://github.com/electron/electron/releases/download/v${version}/${filename}`,
      `https://npmmirror.com/mirrors/electron/${version}/${filename}`,
    ];
    let downloaded = false;
    for (const [index, source] of sources.entries()) {
      const partial = `${zip}.partial`;
      console.log(`下载 Electron ${version}（${index === 0 ? '官方发布源' : '备用镜像，仍验证官方哈希'}）…`);
      try {
        await execute('curl.exe', ['-L', '--fail', '--connect-timeout', '10', '--max-time', index === 0 ? '45' : '180', '-sS', '-o', partial, source], { windowsHide: true, timeout: index === 0 ? 50000 : 185000 });
        if (!(await matches(partial))) throw new Error('下载文件校验不匹配');
        await rename(partial, zip); downloaded = true; break;
      } catch { console.log('此下载源未完成，尝试下一个可用源。'); }
      finally { await unlink(partial).catch(() => {}); }
    }
    if (!downloaded) throw new Error('Electron 下载未完成，请检查网络后重新执行本命令；不会使用未经校验的文件。');
  }
  await mkdir(dist, { recursive: true });
  // 使用系统解压工具，避免系统策略阻止可选原生解压模块；所有路径作为独立参数传递。
  await execute(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', zip, '-C', dist], { windowsHide: true, timeout: 120000 });
  await writeFile(path.join(packageDir, 'path.txt'), 'electron.exe', 'utf8');
  console.log('Electron SHA-256 校验与解压完成');
  return { executable, cache, zip };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await ensureElectron();
