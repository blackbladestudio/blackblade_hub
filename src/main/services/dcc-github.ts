import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

const ACCESS_ERROR = '无法访问私有仓库。请检查网络和仓库权限，登录 GitHub CLI 或设置 BLACKBLADE_GITHUB_TOKEN 后重试。';
class RetryableRequestError extends Error {}

// 只在主进程访问 GitHub。未配置令牌时复用本机 gh 登录，不读取或导出 gh 的凭据。
async function* requestOnce(endpoint: string, binary: boolean): AsyncGenerator<Buffer> {
  const accept = binary ? 'application/octet-stream' : 'application/vnd.github+json';
  const timeout = binary ? 20 * 60_000 : 15_000;
  const token = process.env.BLACKBLADE_GITHUB_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
  if (!token) {
    const child = spawn('gh.exe', ['api', '--hostname', 'github.com', endpoint, '-H', `Accept: ${accept}`], {
      windowsHide: true, timeout, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    });
    const exit = new Promise<number | null>((resolve) => {
      child.on('error', () => resolve(null));
      child.on('close', resolve);
    });
    try {
      yield* child.stdout;
      const code = await exit;
      if (code === null) throw new Error(ACCESS_ERROR);
      if (code !== 0) throw new RetryableRequestError(ACCESS_ERROR);
    } finally {
      if (child.exitCode === null) child.kill();
    }
    return;
  }

  const signal = AbortSignal.timeout(timeout);
  let response = await fetch(`https://api.github.com/${endpoint}`, {
    headers: { Accept: accept, Authorization: `Bearer ${token}`, 'User-Agent': 'BlackBlade-Hub' },
    redirect: 'manual', signal,
  });
  if (binary && response.status === 302) {
    await response.body?.cancel();
    const url = new URL(response.headers.get('location') || '');
    if (url.origin !== 'https://release-assets.githubusercontent.com') throw new Error('下载地址无效');
    // 签名下载地址无需 GitHub 令牌。
    response = await fetch(url, { redirect: 'error', signal });
  }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    if (response.status >= 500) throw new RetryableRequestError('GitHub 暂时不可用');
    throw new Error(`${ACCESS_ERROR} (HTTP ${response.status})`);
  }
  yield* Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
}

// 仅重试尚未收到内容的网络请求，防止把多次响应拼成同一个文件。
async function* request(endpoint: string, binary = false): AsyncGenerator<Buffer> {
  let started = false;
  for (let attempt = 0; ; attempt++) {
    try {
      for await (const chunk of requestOnce(endpoint, binary)) {
        started = true;
        yield chunk;
      }
      return;
    } catch (error) {
      if (started || attempt === 2 || !(error instanceof RetryableRequestError || error instanceof TypeError)) throw error;
      await delay(500 * (attempt + 1));
    }
  }
}

export async function githubJson(endpoint: string) {
  return JSON.parse(await text(request(endpoint)));
}

export interface DccAsset {
  id: number;
  name: string;
  size: number;
  digest?: string;
}

export async function downloadDccAsset(
  repository: string, asset: DccAsset, file: string, onBytes: (count: number) => void,
): Promise<void> {
  const hash = createHash('sha256');
  let size = 0;
  async function* chunks() {
    for await (const chunk of request(`repos/${repository}/releases/assets/${asset.id}`, true)) {
      size += chunk.length;
      if (size > asset.size) throw new Error('下载内容超出预期大小');
      hash.update(chunk);
      onBytes(chunk.length);
      yield chunk;
    }
  }
  await pipeline(chunks(), createWriteStream(file, { flags: 'wx' }));
  if (size !== asset.size || (asset.digest && asset.digest !== 'sha256:' + hash.digest('hex'))) {
    throw new Error(`${asset.name} 下载校验失败`);
  }
}
