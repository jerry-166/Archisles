import { readProfile, validateChannel } from './release-profile.mjs';
import { packager } from '@electron/packager';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureElectron } from './ensure-electron.mjs';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version, productName } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
// PACKAGE_OUT 可把成品打到别的目录（例如正在运行的旧成品还占着 dist/<version> 时）
const args = process.argv.slice(2);
if (args.length && (args.length !== 3 || args[0] !== '--release')) throw new Error('发行构建参数为 --release <公钥配置> <已签名商店目录>');
const profile = args.length ? readProfile(args[1]) : null;
if (profile) console.log('发行物检查通过', validateChannel(profile, args[2]));
const outDir = process.env.PACKAGE_OUT ? path.resolve(process.env.PACKAGE_OUT) : path.join(root, 'dist', version + (profile ? '-store' : ''));
const runtime = await ensureElectron();
// Packager 启动时清理自己的临时根目录，并行的演练与正常包不能共享该目录。
const tmpdir = await mkdtemp(path.join(os.tmpdir(), 'aw-build-'));
const output = await packager({
  tmpdir,
  dir: root, out: outDir, name: 'ActionWorkbench', executableName: 'ActionWorkbench',
  platform: 'win32', arch: 'x64', overwrite: true, asar: true, prune: true,
  afterCopy: [async ({ buildPath }) => {
    if (!profile) return;
    if (path.resolve(buildPath) === path.resolve(root)) throw new Error('不能覆盖开发配置');
    await writeFile(path.join(buildPath, 'core', 'release-profile.json'), JSON.stringify(profile));
  }],
  ...(existsSync(runtime.zip) ? { electronZipDir: runtime.cache } : { electronZipDir: undefined }),
  icon: path.join(root, 'assets/archisles/icons/archisles.ico'),
  appCopyright: productName, win32metadata: { CompanyName: productName, FileDescription: productName, ProductName: productName },
  // /data 是客户端自己的数据库（开发态），不能打进安装包；打包态用 userData 下的库
  ignore: [/^\/\.gitignore$/, /^\/assets\/(?!archisles(?:\/|$)|mascot-crane-256\.png$)/, /^\/(docs|操作手册及脚本|examples)(\/|$)/, /^\/[^/]+\.md$/i, /(?:^|\/)\.env(?:\.|$)/i, /\.(pem|key|p12|pfx|db|sqlite)$/i, /^\/artifacts($|\/)/, /^\/dist($|\/)/, /^\/tests($|\/)/, /^\/scripts($|\/)/, /^\/data($|\/)/, /^\/\.runtime($|\/)/, /^\/\.tmp($|\/)/, /^\/package-lock\.json$/],
}).finally(() => rm(tmpdir, { recursive: true, force: true, maxRetries: 5 }));
console.log(`Windows 客户端已生成：${path.join(output[0], 'ActionWorkbench.exe')}`);
const zip = path.join(outDir, `ActionWorkbench-windows-x64-${version}.zip`);
await promisify(execFile)(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-a', '-cf', zip, '-C', path.dirname(output[0]), path.basename(output[0])], { windowsHide: true, timeout: 120000 });
const digest = createHash('sha256').update(await readFile(zip)).digest('hex');
await writeFile(zip + '.sha256', digest + '  ' + path.basename(zip) + '\n', 'ascii');
console.log(`可分发压缩包：${zip}`);
