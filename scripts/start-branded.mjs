import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit';
import { ensureElectron } from './ensure-electron.mjs';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

// 保留 electron.exe 文件名和原始依赖，避免开发态误用正式版数据目录。
export async function devExecutable() {
  const { executable } = await ensureElectron();
  const ico = fs.readFileSync(path.join(root, 'assets/archisles/icons/archisles.ico'));
  const version = fs.readFileSync(path.join(path.dirname(executable), 'version'), 'utf8').trim();
  const cache = path.join(root, '.runtime');
  const dest = path.join(cache, 'archisles-' + version + '-' + createHash('sha256').update(ico).digest('hex').slice(0, 12));
  const target = path.join(dest, 'electron.exe');
  if (fs.existsSync(target)) return target;
  fs.mkdirSync(cache, { recursive: true });
  const stage = fs.mkdtempSync(path.join(cache, 'dev-'));
  try {
    fs.cpSync(path.dirname(executable), stage, { recursive: true, filter: p => p !== executable });
    const exe = NtExecutable.from(fs.readFileSync(executable));
    const res = NtExecutableResource.from(exe);
    const [group] = Resource.IconGroupEntry.fromEntries(res.entries);
    Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang,
      Data.IconFile.from(ico).icons.map(item => item.data));
    res.outputResource(exe);
    fs.writeFileSync(path.join(stage, 'electron.exe'), Buffer.from(exe.generate()));
    fs.renameSync(stage, dest);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return target;
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const child = spawn(await devExecutable(), [root, ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true });
  child.on('exit', code => { process.exitCode = code ?? 1; });
}
