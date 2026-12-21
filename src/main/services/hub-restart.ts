import { app, BrowserWindow } from 'electron';
import { spawn } from 'node:child_process';
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { cancelRestart, reserveRestart } from './hub-activity';
import type { Pending, Restart } from './hub-updates';

export function lastFailedUpdate(): string {
  try { return readFileSync(path.join(app.getPath('userData'), 'hub-updates', 'failed-update.txt'), 'utf8').trim(); }
  catch { return ''; }
}

export async function cleanupDownloads() {
  const base = path.join(app.getPath('userData'), 'hub-updates');
  for (const item of await readdir(base, { withFileTypes: true }).catch(() => [])) {
    if (!item.isDirectory() || !/^download-[a-zA-Z0-9]{6}$/.test(item.name)) continue;
    const dir = path.join(base, item.name);
    if (Date.now() - (await stat(dir)).mtimeMs > 24 * 3600_000) {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

export async function applyUpdate(pending: Pending, mode: Restart, win: BrowserWindow,
    restore: boolean, allowed: () => boolean, quit: () => void) {
  if (!app.isPackaged || process.platform !== 'win32') throw new Error('仅支持已安装的 Windows 版 Hub。');
  const info = pending.status.updateInfo!;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(pending.file)) hash.update(chunk);
  if (hash.digest('hex') !== info.sha256) throw new Error('缓存校验失败，请重新下载。');
  if (!allowed() || !reserveRestart()) throw new Error('Hub 正在使用中，请稍后重试。');
  try {
    const state = mode === 'exit' || (!restore && mode === 'idle') ? 'exit'
      : !restore ? 'normal' : !win.isVisible() ? 'tray' : win.isMinimized() ? 'minimized'
      : win.isMaximized() ? 'maximized' : 'normal';
    const dir = path.dirname(pending.file);
    const script = path.join(process.resourcesPath, 'tools', 'apply-hub-update.ps1');
    const powershell = path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, '-ParentId', String(process.pid), '-Exe', app.getPath('exe'),
      '-Installer', pending.file, '-Digest', info.sha256, '-Version', info.version, '-Restore', state],
      // Windows PowerShell needs the inherited stdout pipe to signal READY.
      // Release the child with unref() only after the authorization file is written.
      { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PSModulePath$/i.test(key))) });
    // The helper waits for explicit authorization AND process termination before installing.
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(new Error('无法准备静默安装，请确认 Hub 为当前用户安装，且有足够的磁盘空间。'));
      const timer = setTimeout(fail, 45_000);
      child.once('error', fail);
      child.once('exit', () => { clearTimeout(timer); fail(); });
      child.stdout.once('data', data => {
        clearTimeout(timer);
        if (data.toString().trim() !== 'READY') return fail();
        resolve();
      });
    });
    if (!allowed()) throw new Error('任务或窗口状态已变化，更新已推迟。');
    // A fresh per-download directory prevents stale authorization from a prior run.
    writeFileSync(path.join(dir, 'proceed'), String(child.pid), { flag: 'wx' });
    child.stdout.destroy();
    child.unref();
    quit();
  } catch (error) {
    cancelRestart();
    throw error;
  }
}
