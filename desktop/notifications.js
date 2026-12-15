import { mkdir } from 'node:fs/promises';
import path from 'node:path';

export function createDesktopNotifications({ app, shell, Notification, appId, testing = false, timeoutMs = 8000 }) {
  const active = new Set();
  const pending = new Set();
  let prepared = false;
  async function prepare() {
    if (testing || prepared || process.platform !== 'win32' || !Notification.isSupported()) return;
    const directory = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    await mkdir(directory, { recursive: true });
    const shortcut = path.join(directory, app.isPackaged ? '行动工作台.lnk' : '行动工作台（开发）.lnk');
    let existing;
    try { existing = shell.readShortcutLink(shortcut); } catch {}
    if (existing && existing.appUserModelId !== appId) throw new Error('通知快捷方式与其他应用冲突，未覆盖原快捷方式');
    // Electron 的后台注册会采用已有快捷方式的 CLSID。升级时沿用它，避免写入与后台注册竞争。
    const activatorClsid = existing?.toastActivatorClsid || app.toastActivatorCLSID;
    app.setToastActivatorCLSID(activatorClsid);
    const details = { target: process.execPath, args: app.isPackaged ? '' : `"${app.getAppPath()}"`,
      cwd: app.isPackaged ? path.dirname(process.execPath) : app.getAppPath(), description: '每日手账与重点事项',
      appUserModelId: appId, toastActivatorClsid: activatorClsid };
    if (!shell.writeShortcutLink(shortcut, details)) throw new Error('无法注册 Windows 通知入口，请检查开始菜单目录的写入权限');
    prepared = true;
  }
  async function deliver({ title, body }, enabled = true) {
    if (!enabled) return { status: 'disabled', message: 'Windows 桌面通知已关闭。' };
    if (testing) return { status: 'suppressed', message: '自动验收模式已验证投递请求，未实际弹出系统通知。' };
    if (!Notification.isSupported()) return { status: 'unsupported', message: '当前系统不支持桌面通知，应用内通知记录仍会保留。' };
    try { await prepare(); }
    catch (error) { return { status: 'failed', message: error.message }; }
    return new Promise((resolve) => {
      let settled = false;
      const notification = new Notification({ title, body, silent: true });
      active.add(notification);
      if (active.size > 30) active.delete(active.values().next().value);
      const complete = (status, message) => {
        if (settled) return;
        settled = true; clearTimeout(timer); pending.delete(cancel); resolve({ status, message });
      };
      const cancel = () => complete('cancelled', '客户端已关闭，通知投递已停止等待。');
      const timer = setTimeout(() => { active.delete(notification); complete('unconfirmed', '已提交 Windows，但尚未收到显示回执。请检查系统通知、勿扰模式和通知中心。'); }, timeoutMs);
      pending.add(cancel);
      notification.once('show', () => complete('shown', 'Windows 已返回通知显示回执。若未看到横幅，请检查勿扰模式或系统通知中心。'));
      notification.once('failed', (_event, error) => { active.delete(notification); complete('failed', `Windows 通知投递失败：${error || '系统未提供原因'}`); });
      notification.once('close', () => active.delete(notification));
      try { notification.show(); }
      catch (error) { active.delete(notification); complete('failed', `Windows 通知投递失败：${error.message}`); }
    });
  }
  return { prepare, deliver, dispose() { for (const cancel of [...pending]) cancel(); active.clear(); } };
}
