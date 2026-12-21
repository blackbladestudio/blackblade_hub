// Only tasks whose lifetime belongs to Hub block a silent restart.
let running = 0;
let installing = false;

export function hasHubWork(): boolean { return running > 0; }

export function reserveRestart(): boolean {
  if (running || installing) return false;
  installing = true;
  return true;
}

export function cancelRestart(): void { installing = false; }

export function tracked<A extends any[], R>(task: (...args: A) => R) {
  return async (...args: A): Promise<Awaited<R>> => {
    if (installing) throw new Error('Hub 正在更新，请稍后重试。');
    running++;
    try { return await task(...args); }
    finally { running--; }
  };
}
