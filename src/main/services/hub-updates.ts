import type { UpdatePreferences } from '../../types/config';
import type { HubUpdateEvent } from '../../types/ipc';
import type { UpdateStatus } from './auto-updater';

export type Pending = { status: UpdateStatus; file: string };
export type Restart = 'manual' | 'idle' | 'exit';
const minute = 60_000;

export class HubUpdates {
  private next = 0;
  private failures = 0;
  private backgroundSince?: number;
  private running = false;
  private staged?: Pending;
  private preparing?: { digest: string; promise: Promise<Pending> };
  private manual = false;
  private installing = false;
  private blocked = '';

  constructor(private readonly env: {
    preferences(): UpdatePreferences;
    check(): Promise<UpdateStatus>;
    download(status: UpdateStatus, progress: (percent: number) => void): Promise<string>;
    notify(event: HubUpdateEvent): void;
    active(): boolean;
    hidden(): boolean;
    lastFailed(): string;
    apply(pending: Pending, mode: Restart, stillAllowed: () => boolean): Promise<void>;
  }) {}

  private prepare(status: UpdateStatus): Promise<Pending> {
    const digest = status.updateInfo!.sha256;
    if (this.staged?.status.updateInfo?.sha256 === digest) return Promise.resolve(this.staged);
    if (this.preparing) {
      if (this.preparing.digest !== digest) throw new Error('另一个版本正在下载，请稍后重试。');
      return this.preparing.promise;
    }
    this.staged = undefined;
    const version = status.updateInfo!.version;
    const progress = (percent: number) => this.env.notify({ phase: 'downloading', version, percent });
    progress(0);
    const promise = this.env.download(status, progress).then(file => {
      this.staged = { status, file };
      return this.staged;
    }).finally(() => { this.preparing = undefined; });
    this.preparing = { digest, promise };
    return promise;
  }

  private canApply(mode: Restart): boolean {
    if (this.env.active()) return false;
    if (mode === 'manual') return true;
    const p = this.env.preferences();
    return p.autoCheck && p.autoDownload && p.autoInstall && !this.manual &&
      (mode === 'exit' || this.env.hidden());
  }

  private async install(pending: Pending, mode: Restart): Promise<void> {
    if (this.installing || !this.canApply(mode)) throw new Error('Hub 正在执行任务，请稍后重试。');
    this.installing = true;
    try {
      await this.env.apply(pending, mode, () => this.canApply(mode));
    } catch (error) {
      this.installing = false;
      this.blocked = pending.status.updateInfo!.sha256;
      this.staged = undefined;
      throw error;
    }
  }

  async installNow(status: UpdateStatus) {
    if (this.manual || this.installing || this.env.active()) throw new Error('请等待正在进行的任务完成。');
    this.manual = true;
    try {
      const pending = await this.prepare(status);
      await this.install(pending, 'manual');
    } finally { this.manual = false; }
  }

  async onExit(): Promise<boolean> {
    if (this.installing) return true;
    if (!this.staged || !this.canApply('exit')) return false;
    try { await this.install(this.staged, 'exit'); return true; }
    catch { return false; }
  }

  resetIdle() { this.backgroundSince = undefined; }
  preferencesChanged() { this.next = 0; this.resetIdle(); }

  async tick(now = Date.now()): Promise<void> {
    if (this.running || this.manual || this.installing) return;
    const prefs = this.env.preferences();
    if (!prefs.autoCheck || this.env.active()) { this.resetIdle(); return; }
    if (!this.env.hidden()) this.resetIdle();
    else this.backgroundSince ??= now;
    this.running = true;
    try {
      if (now >= this.next) {
        const status = await this.env.check();
        if (this.manual || this.installing || !this.env.preferences().autoCheck) return;
        if (status.error) throw new Error(status.error);
        const info = status.updateInfo;
        if (this.staged?.status.updateInfo?.sha256 !== info?.sha256) this.staged = undefined;
        if (!status.available || !info) this.env.notify({ phase: 'current', version: status.currentVersion });
        else if (!this.env.preferences().autoDownload || this.blocked === info.sha256 || this.env.lastFailed() === info.sha256) {
          this.env.notify({ phase: 'available', version: info.version });
        } else {
          await this.prepare(status);
          const { autoCheck, autoDownload, autoInstall } = this.env.preferences();
          this.env.notify({ phase: 'ready', version: info.version, autoInstall: autoCheck && autoDownload && autoInstall });
        }
        this.next = now + 120 * minute;
        this.failures = 0;
      }
      if (this.staged && !this.installing && this.backgroundSince !== undefined &&
          now - this.backgroundSince >= 5 * minute && this.canApply('idle')) {
        await this.install(this.staged, 'idle');
      }
    } catch {
      this.next = now + Math.min(120, 5 * 2 ** this.failures++) * minute;
      this.env.notify({ phase: 'error' });
    } finally { this.running = false; }
  }
}
