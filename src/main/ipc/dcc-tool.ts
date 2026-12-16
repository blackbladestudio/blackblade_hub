import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import path from 'node:path';
import { DCC_ACTIONS, DCC_TOOLS, dccDownloadSize } from '../../types/dcc-tools';
import type { ScriptResult } from '../../types/ipc';
import { checkDccTool, installDccTool, type DccPlan } from '../services/dcc-tool';

export function registerDccToolHandlers(): void {
  const plans = new Map<string, DccPlan>();
  const busy = new Set<string>();
  const paths = {
    root: path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'BlackBlade', 'ZionDCCTools'),
    maya: path.join(app.getPath('documents'), 'maya'),
    temp: app.getPath('temp'),
  };

  ipcMain.handle('dcc-tool:status', async (_event, id: string) => {
    const tool = DCC_TOOLS.find(item => item.id === id);
    if (!tool) throw new Error('未知的 DCC 工具');
    const plan = await checkDccTool(tool, paths);
    plans.set(id, plan);
    return plan.status;
  });

  ipcMain.handle('dcc-tool:install', async (event, id: string, version: string): Promise<ScriptResult | null> => {
    const tool = DCC_TOOLS.find(item => item.id === id);
    const plan = plans.get(id);
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || !tool || !plan?.status.action || plan.status.latestVersion !== version) {
      return { success: false, error: '请先刷新并确认工具版本' };
    }
    if (busy.has(id)) return { success: false, error: '该工具正在安装中' };
    busy.add(id);
    try {
      const action = DCC_ACTIONS[plan.status.action];
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', title: 'DCC Tool', message: `确认${action} ${tool.name} v${version}？`,
        detail: [
          `下载 ${dccDownloadSize(plan.status.downloadBytes)}${plan.status.includesLegacy ? '（含 LegacyHH）' : ''}，安装到 ${paths.root}。`,
          '请先保存工作并关闭 Maya。官方安装程序会注册 ZionTools 模块，移除冲突的旧模块注册，并调整 Maya 的启动脚本安全偏好。',
          '完成后请重启 Maya。',
        ].join('\n\n'),
        buttons: [`确认${action}`, '取消'], defaultId: 1, cancelId: 1,
      });
      if (response !== 0) return null;
      await installDccTool(tool, paths, plan, (label, percent) => {
        if (!event.sender.isDestroyed()) event.sender.send('dcc-tool:progress', { id, label, percent });
      });
      plans.delete(id);
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : '安装失败' };
    } finally {
      busy.delete(id);
    }
  });
}
