import { tracked } from '../services/hub-activity';
import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DCC_ACTIONS, DCC_TOOLS, dccDownloadSize } from '../../types/dcc-tools';
import type { DccDirectoryChoice, DccToolView, ScriptResult } from '../../types/ipc';
import { compareVersions } from '../services/assethive';
import { currentDccDirectory, dccDirectory, sameDirectory, validateDccDirectory } from '../services/dcc-directories';
import { checkDccTool, installDccTool, readInstallation, type DccPaths, type DccPlan } from '../services/dcc-tool';

export function registerDccToolHandlers(): void {
  const plans = new Map<string, { plan: DccPlan; paths: DccPaths; view: DccToolView }>();
  const busy = new Set<string>();
  const hub = app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath();
  const maya = path.join(app.getPath('documents'), 'maya');
  const record = (id: string) => path.join(app.getPath('userData'), `dcc-${id}.txt`);

  ipcMain.handle('dcc-tool:status', async (event, id: string, choice?: DccDirectoryChoice) => {
    const tool = DCC_TOOLS.find(item => item.id === id);
    if (!tool) throw new Error('未知的 DCC 工具');
    if (busy.has(id)) throw new Error('工具正在处理中，请稍后重试。');
    busy.add(id);
    try {
      const defaultDir = path.join(hub, tool.name);
      const oldDir = path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'BlackBlade', tool.name);
      const currentDir = currentDccDirectory(tool, maya, record(id), oldDir, defaultDir);
      const previous = plans.get(id);
      let root = previous && previous.view.currentDir === currentDir ? previous.paths.root : currentDir;
      if (choice === 'browse') {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (!win) throw new Error('无法打开目录选择框。');
        const result = await dialog.showOpenDialog(win, {
          title: `选择安装位置，将自动创建 ${tool.name} 子目录`,
          defaultPath: path.dirname(root), properties: ['openDirectory'],
        });
        if (!result.canceled && result.filePaths[0]) root = dccDirectory(result.filePaths[0], tool);
        else if (previous) return previous.view;
      } else if (choice === 'default') root = defaultDir;
      else if (choice === 'current') root = currentDir;
      if (choice) validateDccDirectory(root, hub, currentDir);
      if (sameDirectory(root, currentDir)) root = currentDir;
      const current = root === currentDir ? undefined : readInstallation({ root: currentDir, maya });
      const paths = { root, maya, previousRoot: current?.version ? currentDir : undefined };
      const plan = await checkDccTool(tool, paths);
      const view: DccToolView = { ...plan.status, installDir: root, defaultDir, currentDir };
      if (current?.version) {
        view.installedVersion = current.version;
        if (view.latestVersion && compareVersions(current.version, view.latestVersion) > 0) {
          view.action = null;
          view.error = '本机版本高于发布版本，无法在新位置安装旧版本。';
        }
      }
      plans.set(id, { plan, paths, view });
      return view;
    } finally {
      busy.delete(id);
    }
  });

  ipcMain.handle('dcc-tool:install', tracked(async (event, id: string, version: string, installDir: string): Promise<ScriptResult | null> => {
    const tool = DCC_TOOLS.find(item => item.id === id);
    const pending = plans.get(id);
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || !tool || !pending?.view.action || pending.view.latestVersion !== version || pending.paths.root !== installDir) {
      return { success: false, error: '请先刷新并确认工具版本和安装位置' };
    }
    if (busy.has(id)) return { success: false, error: '该工具正在安装中' };
    busy.add(id);
    try {
      const { plan, paths, view } = pending;
      validateDccDirectory(paths.root, hub, view.currentDir);
      const action = paths.previousRoot ? '重新安装' : DCC_ACTIONS[pending.view.action];
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', title: 'DCC Tool', message: `确认${action} ${tool.name} v${version}？`,
        detail: [
          plan.studioVersion ? 'Maya 核心包从 GitHub 正式版下载，核对清单、文件大小和 SHA-256。安装脚本和所需的 LegacyHH 由工作室内网提供。' : view.notice,
          `下载 ${dccDownloadSize(plan.status.downloadBytes)}${plan.status.includesLegacy ? '（含 LegacyHH）' : ''}，安装到 ${paths.root}。`,
          paths.previousRoot ? `将切换 Maya 注册位置。旧文件保留在 ${paths.previousRoot}，不会自动删除。` : '',
          '请先保存工作并关闭 Maya。官方安装程序会注册 ZionTools 模块，移除冲突的旧模块注册，并调整 Maya 的启动脚本安全偏好。',
          '完成后请重启 Maya。',
        ].filter(Boolean).join('\n\n'),
        buttons: [`确认${action}`, '取消'], defaultId: 1, cancelId: 1,
      });
      if (response !== 0) return null;
      await installDccTool(tool, paths, plan, (label, percent) => {
        if (!event.sender.isDestroyed()) event.sender.send('dcc-tool:progress', { id, label, percent });
      });
      plans.delete(id);
      // Maya 注册已成功，辅助记录写入失败也不应误报为安装失败。
      await writeFile(record(id), paths.root, 'utf8').catch(() => console.warn('无法保存 DCC 安装位置备份'));
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : '安装失败' };
    } finally {
      busy.delete(id);
    }
  }));
}
