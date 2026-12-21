import type { UpdatePreferences } from '../../types/config';
import type { HubUpdateEvent } from '../../types/ipc';
import type { UpdateStatus } from './auto-updater';

export type Pending = { status: UpdateStatus; file: string };
const minute = 60_000;

export class HubUpdates {
  private next = 0;
  private failures = 0;
  private running = false;
  private staged?: Pending;
  private preparing?: { digest: string; promise: Promise<Pending> };
  private manual = false;
  private blocked = '';

  constructor(private readonly env: {
    preferences(): UpdatePreferences;
    check(): Promise<UpdateStatus>;
    download(status: UpdateStatus, progress: (percent: number) => void): Promise<string>;
    notify(event: HubUpdateEvent): void;
    active(): boolean;
    lastFailed(): string;
    apply(pending: Pending, stillAllowed: () => boolean): Promise<void>;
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

  // Only the main-process confirmation handler may invoke this path.
  async installNow(status: UpdateStatus) {
    if (this.manual || this.env.active()) throw new Error('请等待正在进行的任务完成。');
    this.manual = true;
    try {
      const pending = await this.prepare(status);
      if (this.env.active()) throw new Error('Hub 正在执行任务，请稍后重试。');
      try {
        await this.env.apply(pending, () => !this.env.active());
      } catch (error) {
        this.blocked = pending.status.updateInfo!.sha256;
        this.staged = undefined;
        throw error;
      }
    } finally { this.manual = false; }
  }

  preferencesChanged() { this.next = 0; }

  async tick(now = Date.now()): Promise<void> {
    if (this.running || this.manual || now < this.next || !this.env.preferences().autoCheck || this.env.active()) return;
    this.running = true;
    try {
      const status = await this.env.check();
      if (this.manual || !this.env.preferences().autoCheck) return;
      if (status.error) throw new Error(status.error);
      const info = status.updateInfo;
      if (this.staged?.status.updateInfo?.sha256 !== info?.sha256) this.staged = undefined;
      if (!status.available || !info) this.env.notify({ phase: 'current', version: status.currentVersion });
      else if (!this.env.preferences().autoDownload || this.blocked === info.sha256 || this.env.lastFailed() === info.sha256) {
        this.env.notify({ phase: 'available', version: info.version });
      } else {
        await this.prepare(status);
        this.env.notify({ phase: 'ready', version: info.version });
      }
      this.next = now + 120 * minute;
      this.failures = 0;
    } catch {
      this.next = now + Math.min(120, 5 * 2 ** this.failures++) * minute;
      this.env.notify({ phase: 'error' });
    } finally { this.running = false; }
  }
}
