import { app } from 'electron';
import signingKey from './hub-signing-key.json';
import { createHash, verify } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import * as path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const API = 'https://api.github.com';
const RELEASES = '/repos/blackbladestudio/blackblade_hub/releases';
const WEB = 'https://github.com/blackbladestudio/blackblade_hub/releases';
const VERSION = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;
const MAX_SIZE = 512 * 1024 * 1024;

export interface UpdateInfo {
  version: string;
  notes: string;
  url: string;
  date: string;
  size: number;
  sha256: string;
}

export interface UpdateStatus {
  available: boolean;
  currentVersion: string;
  updateInfo?: UpdateInfo;
  error?: string;
}

function githubHeaders(accept: string): Record<string, string> {
  const token = process.env.STUDIO_HUB_GITHUB_TOKEN?.trim();
  return {
    Accept: accept,
    'User-Agent': 'BlackBlade-Studio-Hub',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export function parseRelease(release: any): UpdateInfo {
  const version = typeof release?.tag_name === 'string' && release.tag_name.startsWith('v')
    ? release.tag_name.slice(1) : '';
  if (!VERSION.test(version) || release.draft || release.prerelease || !Array.isArray(release.assets)) {
    throw new Error('GitHub Release 版本格式无效');
  }
  const names = [`BlackBlade.Hub.Setup.${version}.exe`, `BlackBlade Hub Setup ${version}.exe`];
  const assets = release.assets.filter((asset: any) => asset && names.includes(asset.name));
  const asset = assets[0];
  if (assets.length !== 1 || !Number.isSafeInteger(asset.id) || asset.id <= 0
      || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_SIZE) {
    throw new Error('GitHub Release 缺少唯一的 Windows 安装包');
  }
  const digest = typeof asset.digest === 'string' ? /^sha256:([a-f\d]{64})$/i.exec(asset.digest) : null;
  if (!digest) throw new Error('安装包缺少 SHA-256 校验值');
  return {
    version,
    notes: typeof release.body === 'string' ? release.body : '',
    url: `${API}${RELEASES}/assets/${asset.id}`,
    date: typeof release.published_at === 'string' ? release.published_at : '',
    size: asset.size,
    sha256: digest[1].toLowerCase(),
  };
}

function isNewer(version: string, current: string): boolean {
  if (!VERSION.test(current)) throw new Error('当前 Hub 版本格式无效');
  const parts = current.split('.').map(Number);
  for (const [i, part] of version.split('.').map(Number).entries()) {
    if (part !== parts[i]) return part > parts[i];
  }
  return false;
}

function installerName(version: string) {
  return `BlackBlade.Hub.Setup.${version}.exe`;
}

function installerUrl(version: string) {
  return `${WEB}/download/v${version}/${installerName(version)}`;
}

// 公开下载只允许固定仓库跳转一次到 GitHub 的附件 CDN。认证仅用于私有仓库 API。
async function download(url: string, signal: AbortSignal, authenticated = false): Promise<Response> {
  const response = await fetch(url, {
    ...(authenticated ? { headers: githubHeaders('application/octet-stream') } : {}),
    redirect: 'manual', signal,
  });
  if (response.status !== 302) return response;
  await response.body?.cancel();
  const target = new URL(response.headers.get('location') || 'about:blank');
  if (target.origin !== 'https://release-assets.githubusercontent.com' || target.username || target.password) {
    throw new Error('GitHub 附件跳转地址无效');
  }
  return fetch(target, { redirect: 'error', signal });
}

async function readManifest(version: string, signal: AbortSignal, privateAsset?: number): Promise<UpdateInfo> {
  const response = privateAsset
    ? await download(`${API}${RELEASES}/assets/${privateAsset}`, signal, true)
    : await download(`${WEB}/download/v${version}/hub-update.json`, signal);
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error(`无法读取 Hub 更新清单（HTTP ${response.status}），请稍后重试。`);
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)) {
    length += chunk.length;
    if (length > 64 * 1024) throw new Error('Hub 更新清单过大');
    chunks.push(chunk);
  }
  const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (manifest?.version !== version || manifest.name !== installerName(version) ||
      !Number.isSafeInteger(manifest.size) || manifest.size < 1 || manifest.size > MAX_SIZE ||
      typeof manifest.sha256 !== 'string' || !/^[a-f\d]{64}$/.test(manifest.sha256)) {
    throw new Error('Hub 更新清单与发布版本不匹配或缺少校验值');
  }
  const payload = JSON.stringify(['BlackBladeHub/windows-x64', version, manifest.name, manifest.size,
    manifest.sha256, manifest.notes]);
  if (typeof manifest.signature !== 'string' || !verify(null, Buffer.from(payload), {
    key: Buffer.from(signingKey.publicKey, 'base64'), format: 'der', type: 'spki',
  }, Buffer.from(manifest.signature, 'base64'))) throw new Error('Hub 更新清单签名无效');
  return {
    version, size: manifest.size, sha256: manifest.sha256, url: installerUrl(version), date: '',
    notes: typeof manifest.notes === 'string' ? manifest.notes.trim().slice(0, 4000) : '',
  };
}

async function latest(current: string, signal: AbortSignal): Promise<UpdateInfo | undefined> {
  const response = await fetch(`${WEB}/latest`, { redirect: 'manual', signal });
  await response.body?.cancel();
  if (response.status === 404 && process.env.STUDIO_HUB_GITHUB_TOKEN?.trim()) {
    const api = await fetch(`${API}${RELEASES}/latest`, {
      headers: githubHeaders('application/vnd.github+json'), redirect: 'error', signal,
    });
    if (!api.ok) {
      await api.body?.cancel();
      throw new Error(`无法读取私有 Hub 版本（HTTP ${api.status}）`);
    }
    const release = await api.json() as any;
    const info = parseRelease(release);
    if (!isNewer(info.version, current)) return;
    const metadata = release.assets.filter((a: any) => a.name === 'hub-update.json');
    if (metadata.length !== 1 || !Number.isSafeInteger(metadata[0].id) || metadata[0].id <= 0) {
      throw new Error('缺少 Hub 更新清单');
    }
    const signed = await readManifest(info.version, signal, metadata[0].id);
    if (signed.size !== info.size || signed.sha256 !== info.sha256) throw new Error('Hub 安装包与签名不符');
    return { ...signed, url: info.url };
  }
  if (response.status !== 302) throw new Error(`无法检查 Hub 更新（HTTP ${response.status}），请稍后重试。`);
  const prefix = WEB + '/tag/v';
  const location = response.headers.get('location') || '';
  const version = location.slice(prefix.length);
  if (!location.startsWith(prefix) || !VERSION.test(version)) throw new Error('Hub 正式版地址无效');
  return isNewer(version, current) ? readManifest(version, signal) : undefined;
}

export async function checkForUpdates(): Promise<UpdateStatus> {
  const currentVersion = app.getVersion();
  try {
    const updateInfo = await latest(currentVersion, AbortSignal.timeout(20_000));
    return { available: !!updateInfo, currentVersion, updateInfo };
  } catch (err) {
    const error = err instanceof Error && err.name === 'Error' ? err.message : '请检查网络连接后重试。';
    return { available: false, currentVersion, error };
  }
}

let downloading = false;

export async function downloadInstaller(status: UpdateStatus, progress?: (percent: number) => void): Promise<string> {
  const info = status.updateInfo;
  if (!status.available || !info) throw new Error('没有可用更新');
  if (downloading) throw new Error('正在下载更新');
  downloading = true;
  let tempDir: string | undefined;
  try {
    const authenticated = /^https:\/\/api\.github\.com\/repos\/blackbladestudio\/blackblade_hub\/releases\/assets\/[1-9]\d*$/.test(info.url);
    if (!VERSION.test(info.version) || (!authenticated && info.url !== installerUrl(info.version)) ||
        !/^[a-f\d]{64}$/.test(info.sha256) || !Number.isSafeInteger(info.size) || info.size < 1 || info.size > MAX_SIZE) {
      throw new Error('Hub 安装包地址或校验信息无效');
    }
    const signal = AbortSignal.timeout(15 * 60_000);
    const response = await download(info.url, signal, authenticated);
    if (response.status !== 200 || !response.body || response.headers.get('content-type')?.includes('json')) {
      await response.body?.cancel();
      throw new Error(`GitHub 安装包下载失败：HTTP ${response.status}`);
    }

    const cache = path.join(app.getPath('userData'), 'hub-updates');
    await mkdir(cache, { recursive: true });
    tempDir = await mkdtemp(path.join(cache, 'download-'));
    const tempPath = path.join(tempDir, 'Studio-Hub-Setup.exe');
    const hash = createHash('sha256');
    let bytes = 0;
    let reported = 0;
    await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes > info.size) return done(new Error('安装包超出 GitHub 公布的大小'));
        hash.update(chunk);
        // Only the verified, closed file is ready. Leave the last step to the caller.
        const percent = Math.min(99, Math.floor(bytes * 100 / info.size));
        if (percent > reported) {
          reported = percent;
          progress?.(percent);
        }
        done(null, chunk);
      },
    }), createWriteStream(tempPath, { flags: 'wx' }), { signal });
    if (bytes !== info.size || hash.digest('hex') !== info.sha256) {
      throw new Error('安装包校验失败');
    }
    tempDir = undefined;
    return tempPath;
  } finally {
    downloading = false;
    if (tempDir) await rm(tempDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}
