import { dialog, ipcMain, type BrowserWindow, type WebContents } from 'electron';
import * as autoUpdater from '../services/auto-updater';

export function registerUpdaterHandlers(install: (status: autoUpdater.UpdateStatus) => Promise<void>,
    getMainWindow: () => BrowserWindow | null): void {
  // 下载时使用确认前主进程查到的版本、地址和摘要，不能让渲染进程提供下载地址。
  const pending = new WeakMap<WebContents, autoUpdater.UpdateStatus>();
  ipcMain.handle('updater:check', async ({ sender }) => {
    pending.delete(sender);
    const status = await autoUpdater.checkForUpdates();
    if (status.available) pending.set(sender, status);
    return status;
  });

  ipcMain.handle('updater:download-and-install', async ({ sender, senderFrame }, version: string) => {
    const status = pending.get(sender);
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.webContents !== sender || !senderFrame || senderFrame !== sender.mainFrame ||
        !win.isVisible() || win.isMinimized() || !status?.updateInfo || status.updateInfo.version !== version) {
      return { success: false, error: '请重新检查并确认 Hub 版本。' };
    }
    pending.delete(sender);
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', title: 'BlackBlade Hub 更新',
        message: '安装 Hub v' + version + ' 并重启？',
        detail: ['确认后会退出并重新启动 Hub。', status.updateInfo.notes].filter(Boolean).join('\n\n'),
        buttons: ['安装并重启', '稍后'], defaultId: 1, cancelId: 1, noLink: true,
      });
      if (response !== 0 || win.isDestroyed() || sender.isDestroyed() || sender.mainFrame !== senderFrame) {
        return { success: false, cancelled: true };
      }
      await install(status);
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}
