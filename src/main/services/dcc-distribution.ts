import { createHash, verify } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { studioObject } from './studio-object';
import type { DccTool } from '../../types/dcc-tools';
import maya from './dcc-maya.json';

const sources: Record<DccTool['id'], typeof maya> = { 'zion-maya': maya };

export interface DccAsset {
  name: string;
  size: number;
  sha256: string;
}

export interface DccRelease {
  product: string;
  dcc: string;
  version: string;
  legacyVersion: string;
  draft?: boolean;
  prerelease?: boolean;
  assets: DccAsset[];
}

// 仅从固定仓库的 Latest 正式版定位清单，清单本身不能指定下载 URL 或安装脚本。
const RELEASES = 'https://github.com/blackbladestudio/ZionDCCTools/releases';
const MAX_CORE = 64 * 1024 * 1024;
const VERSION = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;

async function redirect(url: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(url, { redirect: 'manual', signal });
  await response.body?.cancel();
  const location = response.headers.get('location');
  if (response.status !== 302 || !location) throw new Error('GitHub 附件不可用');
  return location;
}

async function* githubBytes(url: string, limit: number, signal: AbortSignal): AsyncGenerator<Buffer> {
  const target = new URL(await redirect(url, signal));
  if (target.origin !== 'https://release-assets.githubusercontent.com' || target.username || target.password) {
    throw new Error('GitHub 附件跳转地址无效');
  }
  const response = await fetch(target, { redirect: 'error', signal });
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('GitHub 附件不可用或过大');
  }
  let size = 0;
  for await (const chunk of Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)) {
    size += chunk.length;
    if (size > limit) throw new RangeError('发布文件超出预期大小');
    yield chunk;
  }
}

export async function getGithubCore(): Promise<{ version: string; asset: DccAsset }> {
  const signal = AbortSignal.timeout(10_000);
  const url = await redirect(RELEASES + '/latest/download/release.json', signal);
  const version = url.slice((RELEASES + '/download/v').length, -'/release.json'.length);
  if (!VERSION.test(version) || url !== `${RELEASES}/download/v${version}/release.json`) {
    throw new Error('GitHub 正式版地址无效');
  }
  const bytes = await buffer(githubBytes(url, 64 * 1024, signal));
  const manifest = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  const asset = manifest?.assets?.[0];
  if (manifest?.product !== 'ZionDCCTools' || manifest.dcc !== 'Maya' ||
      manifest.version !== version || manifest.distribution !== 'release-zip-only' ||
      manifest.draft || manifest.prerelease || 'legacyVersion' in manifest ||
      typeof manifest.sourceCommit !== 'string' || !/^[0-9a-f]{40}$/.test(manifest.sourceCommit) ||
      !Array.isArray(manifest.assets) || manifest.assets.length !== 1 ||
      asset?.name !== `ZionDCCTools-Maya-${version}-win64.zip` ||
      !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_CORE ||
      typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(asset.sha256)) {
    throw new Error('GitHub 核心包清单无效');
  }
  return { version, asset: { name: asset.name, size: asset.size, sha256: asset.sha256 } };
}

async function* githubCoreBytes(version: string, asset: DccAsset) {
  if (!VERSION.test(version) || asset.name !== `ZionDCCTools-Maya-${version}-win64.zip`) {
    throw new Error('只允许从 GitHub 下载确认版本的 Maya 核心包');
  }
  const url = `${RELEASES}/download/v${version}/${asset.name}`;
  const signal = AbortSignal.timeout(120_000);
  try {
    const sidecar = await buffer(githubBytes(url + '.sha256', 512, signal));
    if (sidecar.toString('utf8').trim() !== `${asset.sha256}  ${asset.name}`) {
      throw new Error('核心包校验文件与清单不一致');
    }
    yield* githubBytes(url, asset.size, signal);
  } catch {
    throw new Error('GitHub 核心包下载或校验失败，请刷新版本后重试。');
  }
}

function request(tool: DccTool, key: string, limit: number, timeout = 15_000) {
  return studioObject(sources[tool.id].prefix + '/' + key, limit, timeout);
}

export async function getDccRelease(tool: DccTool): Promise<DccRelease> {
  const bytes = await buffer(request(tool, 'latest.json', 64 * 1024));
  try {
    const { payload, signature } = JSON.parse(bytes.toString('utf8'));
    const data = Buffer.from(payload, 'base64');
    const valid = verify('sha256', data, {
      key: Buffer.from(sources[tool.id].publicKey, 'base64'), format: 'der', type: 'spki', dsaEncoding: 'ieee-p1363',
    }, Buffer.from(signature, 'base64'));
    if (valid) return JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    // 清单格式和签名错误统一处理，禁止回退到未签名版本。
  }
  throw new Error('内网版本清单签名校验失败，请联系工具管理员。');
}

export async function getDccInstaller(tool: DccTool, version: string): Promise<Buffer> {
  const script = await buffer(request(tool, `v${version}/install_zion_dcc_tools.ps1`, 256 * 1024));
  if (createHash('sha256').update(script).digest('hex') !== sources[tool.id].installerSha256) {
    throw new Error('安装脚本校验失败');
  }
  // 注册脚本用批处理写 .mod，随后按 UTF-8 读取。只在此子进程切换代码页，
  // 并分别校验内网原件和实际执行的临时副本，避免中文路径被写成系统默认编码。
  const utf8 = Buffer.from(script.toString('utf8').replace('/d /c `"', '/d /c `"chcp 65001 >nul & '));
  if (createHash('sha256').update(utf8).digest('hex') !== sources[tool.id].utf8InstallerSha256) {
    throw new Error('安装脚本 UTF-8 兼容处理校验失败');
  }
  return utf8;
}

export async function downloadDccAsset(
  tool: DccTool, version: string, asset: DccAsset, file: string, onBytes: (count: number) => void,
  source: 'studio' | 'github' = 'studio',
): Promise<void> {
  const hash = createHash('sha256');
  let size = 0;
  async function* chunks() {
    const stream = source === 'github' ? githubCoreBytes(version, asset)
      : request(tool, `v${version}/${asset.name}`, asset.size, 20 * 60_000);
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > asset.size) throw new RangeError('发布文件超出预期大小');
      hash.update(chunk);
      onBytes(chunk.length);
      yield chunk;
    }
  }
  await pipeline(chunks(), createWriteStream(file, { flags: 'wx' }));
  if (size !== asset.size || hash.digest('hex') !== asset.sha256) {
    throw new Error(`${asset.name} 下载校验失败`);
  }
  // 离线安装程序会再校验一次，校验值取自确认版本时的清单。
  await writeFile(file + '.sha256', `${asset.sha256}  ${asset.name}\n`, { flag: 'wx' });
}
