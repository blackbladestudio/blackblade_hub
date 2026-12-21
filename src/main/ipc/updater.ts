import { ipcMain, type WebContents } from 'electron';
import * as autoUpdater from '../services/auto-updater';

export function registerUpdaterHandlers(install: (status: autoUpdater.UpdateStatus) => Promise<void>): void {
  // 下载时使用确认前主进程查到的版本、地址和摘要，不能让渲染进程提供下载地址。
  const pending = new WeakMap<WebContents, autoUpdater.UpdateStatus>();
  ipcMain.handle('updater:check', async ({ sender }) => {
    pending.delete(sender);
    const status = await autoUpdater.checkForUpdates();
    if (status.available) pending.set(sender, status);
    return status;
  });

  ipcMain.handle('updater:download-and-install', async ({ sender }, version: string) => {
    const status = pending.get(sender);
    if (!status?.updateInfo || status.updateInfo.version !== version) {
      return { success: false, error: '请重新检查并确认 Hub 版本。' };
    }
    pending.delete(sender);
    try {
      await install(status);
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}
