import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { NtExecutable, NtExecutableResource, Resource } from 'resedit';

const run = (exe, args) => execFileSync(exe, args, { windowsHide: true, stdio: 'inherit' });
const hash = (file, alg = 'sha256', encoding = 'hex') => createHash(alg).update(fs.readFileSync(file)).digest(encoding);
const { version } = JSON.parse(fs.readFileSync('package.json'));
const out = path.resolve(process.env.PACKAGE_OUT || path.join('dist', version));
const name = 'Archisles-Setup-' + version + '-x64.exe';
const icon = path.resolve('assets/archisles/icons/archisles.ico');
const zip = path.join(out, 'ActionWorkbench-windows-x64-' + version + '.zip');
const nsis = path.resolve('artifacts/nsis-3.0.4.1.7z');
const check = process.argv.includes('--check');
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'archisles-setup-'));
const output = path.join(check ? stage : out, name);

function verifyIcon(file) {
  const exe = NtExecutable.from(fs.readFileSync(file), { ignoreCert: true });
  const { entries } = NtExecutableResource.from(exe);
  const [group] = Resource.IconGroupEntry.fromEntries(entries);
  const ico = fs.readFileSync(icon);
  assert.equal(group.icons.length, ico.readUInt16LE(4), file);
  for (const [i, layer] of group.icons.entries()) {
    const entry = entries.find(e => e.type === 3 && e.id === layer.iconID);
    const offset = ico.readUInt32LE(18 + i * 16);
    const size = ico.readUInt32LE(14 + i * 16);
    assert.ok(Buffer.from(entry.bin).equals(ico.subarray(offset, offset + size)), file + ' icon ' + layer.width);
  }
}

try {
  run(process.execPath, ['scripts/verify-distribution.mjs']);
  fs.mkdirSync(path.dirname(nsis), { recursive: true });
  if (!fs.existsSync(nsis)) {
    const tmp = path.join(stage, 'nsis.7z');
    run('curl.exe', ['-fsSL', '--max-time', '120', '-o', tmp,
      'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z']);
    fs.copyFileSync(tmp, nsis);
  }
  assert.equal(hash(nsis, 'sha512', 'base64'), 'VKMiizYdmNdJOWpRGz4trl4lD++BvYP2irAXpMilheUP0pc93iKlWAoP843Vlraj8YG19CVn0j+dCo/hURz9+Q==');
  run('7z.exe', ['x', '-y', '-bso0', nsis, '-o' + path.join(stage, 'nsis')]);
  run(path.join(process.env.SystemRoot, 'System32/tar.exe'), ['-xf', zip, '-C', stage]);
  const source = path.join(stage, 'ActionWorkbench-win32-x64');
  verifyIcon(path.join(source, 'ActionWorkbench.exe'));
  const files = fs.readdirSync(source, { recursive: true });
  const remove = path.join(stage, 'remove.nsh');
  const lines = [];
  for (const file of files.reverse()) {
    assert.match(file, /^[\w. \\-]+$/);
    if (file === 'ActionWorkbench.exe') continue;
    const cmd = fs.statSync(path.join(source, file)).isDirectory() ? 'RMDir' : 'Delete';
    lines.push(cmd + ' "$INSTDIR\\' + file + '"');
  }
  fs.writeFileSync(remove, lines.join('\r\n'));
  // NSIS 欢迎页和完成页使用 164×314 BMP，在构建时排版现有品牌图标。
  const wizard = path.join(stage, 'wizard.bmp');
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Drawing
    $img = [Drawing.Image]::FromFile((Resolve-Path 'assets/archisles/icons/app-256.png').Path)
    $bmp = New-Object Drawing.Bitmap 164,314
    $canvas = [Drawing.Graphics]::FromImage($bmp)
    $canvas.Clear([Drawing.ColorTranslator]::FromHtml('#173E64'))
    $canvas.InterpolationMode = 'HighQualityBicubic'
    $canvas.DrawImage($img, 22, 97, 120, 120)
    $bmp.Save('${wizard.replaceAll("'", "''")}', [Drawing.Imaging.ImageFormat]::Bmp)
    $canvas.Dispose()
    $img.Dispose()
    $bmp.Dispose()
  `]);
  const id = randomUUID();
  run(path.join(stage, 'nsis/Bin/makensis.exe'), ['/V2', '/INPUTCHARSET', 'UTF8', '/DOUTPUT=' + output,
    '/DWIZARD=' + wizard, '/DNUMERIC=' + version.split('-')[0] + '.0', '/DVERSION=' + version, '/DICON=' + icon, '/DSOURCE=' + source,
    '/DDELETE_LIST=' + remove, ...(check ? ['/DCHECK=' + stage, '/DCHECKID=' + id] : []), path.resolve('scripts/archisles.nsi')]);
  verifyIcon(output);
  if (!check) {
    fs.writeFileSync(output + '.sha256', hash(output) + '  ' + name + '\n');
    console.log(output);
  } else {
    const installed = path.join(stage, 'app');
    const uninstall = path.join(installed, 'Uninstall.exe');
    const marker = path.join(installed, 'personal.txt');
    run(output, ['/S']);
    verifyIcon(uninstall);
    fs.writeFileSync(marker, 'preserve');
    run(output, ['/S']);
    for (const item of ['menu.lnk', 'desktop.lnk']) assert.ok(fs.existsSync(path.join(stage, item)));
    for (const file of files) {
      if (fs.statSync(path.join(source, file)).isFile()) assert.equal(hash(path.join(installed, file)), hash(path.join(source, file)), file);
    }
    run(process.execPath, ['scripts/acceptance-brand.mjs', '--installed', path.join(installed, 'ActionWorkbench.exe')]);
    run(uninstall, ['/S', '_?=' + installed]);
    assert.deepEqual(fs.readdirSync(installed).filter(f => f !== 'Uninstall.exe'), ['personal.txt']);
    for (const item of ['menu.lnk', 'desktop.lnk']) assert.ok(!fs.existsSync(path.join(stage, item)));
    console.log('安装、覆盖升级、启动、卸载和用户文件保留验证通过');
  }
} finally {
  fs.rmSync(stage, { recursive: true, force: true, maxRetries: 6 });
}
