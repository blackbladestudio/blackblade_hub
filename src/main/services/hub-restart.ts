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
    const script = path.join(process.resourcesPath, 'tools', 'start-hub-update.ps1');
    const powershell = path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, '-ParentId', String(process.pid), '-Exe', app.getPath('exe'),
      '-Installer', pending.file, '-Digest', info.sha256, '-Version', info.version, '-Restore', state],
      // Only the short-lived launcher shares a pipe with Electron.
      { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PSModulePath$/i.test(key))) });
    // The independent worker waits for explicit authorization AND Hub termination.
    const worker = await new Promise<string>((resolve, reject) => {
      let output = '';
      const fail = () => reject(new Error('无法准备静默安装，请确认 Hub 为当前用户安装，且有足够的磁盘空间。'));
      const timer = setTimeout(fail, 45_000);
      child.once('error', fail);
      child.stdout.on('data', data => { output += data; });
      child.once('close', code => {
        clearTimeout(timer);
        const ready = /^READY ([1-9]\d*)$/.exec(output.trim());
        if (code !== 0 || !ready) return fail();
        resolve(ready[1]);
      });
    });
    if (!allowed()) throw new Error('任务或窗口状态已变化，更新已推迟。');
    // A fresh per-download directory prevents stale authorization from a prior run.
    writeFileSync(path.join(dir, 'proceed'), worker, { flag: 'wx' });
    quit();
  } catch (error) {
    cancelRestart();
    throw error;
  }
}
