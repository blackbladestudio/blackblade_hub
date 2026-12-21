import { tracked } from '../services/hub-activity';
import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { P4vPluginStatus, ScriptResult } from '../../types/ipc';
import { compareVersions } from '../services/assethive';
import { applyP4vPackage, hasP4vMenu, latestP4vPackage } from '../services/p4v-feishu';

const receipt = () => path.join(app.getPath('userData'), 'p4v-feishu-version.txt');

async function status(): Promise<P4vPluginStatus> {
  const installed = await hasP4vMenu();
  const version = installed ? await readFile(receipt(),'utf8').catch(()=>'') : '';
  const local = /^\d+\.\d+\.\d+$/.test(version) ? version : null;
  const latest = await latestP4vPackage();
  const diff = local ? compareVersions(local,latest.version) : 0;
  if (diff > 0) throw new Error('本机插件高于发布版本，已阻止降级。');
  return {installed, local, latest:latest.version, update:diff < 0};
}

export function registerP4vPlugin(): void {
  let busy = false;
  ipcMain.handle('p4v-feishu:status', status);
  ipcMain.handle('p4v-feishu:manage', tracked(async (event): Promise<ScriptResult> => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || busy) return {success:false, error:'另一个安装窗口正在处理，请稍后再试。'};
    busy = true;
    try {
      const view = await status();
      const action = !view.installed ? '安装' : view.update || !view.local ? '更新' : '修复';
      const buttons = view.installed ? [action,'卸载','取消'] : [action,'取消'];
      const {response} = await dialog.showMessageBox(win, {
        title:'P4V 关联飞书', type:'question', buttons, cancelId:buttons.length-1, defaultId:0,
        message:'P4V 关联飞书  ·  v' + view.latest,
        detail:'请先保存工作并退出 P4V。Hub 将通过工作室内网授权，从 GitHub 下载并校验安装程序，仅修改当前用户的右键菜单。\n\n安装后在 Pending 或 Submitted 中右键一条编号 CL，选择「关联飞书工作项」。'
      });
      if (response === buttons.length-1) return {success:false};
      const remove = response === 1;
      const pkg = await latestP4vPackage();
      if (pkg.version !== view.latest) throw new Error('发布版本已变化，请重新确认。');
      await applyP4vPackage(pkg,remove);
      if (remove) await rm(receipt(),{force:true});
      else await writeFile(receipt(),pkg.version,'utf8');
      return {success:true};
    } catch (error) {
      return {success:false,error:error instanceof Error ? error.message : '无法管理 P4V 插件。'};
    } finally { busy = false; }
  }));
}
