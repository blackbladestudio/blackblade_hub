import { createHash, verify } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { Client } from 'minio';
import { minio } from '../../config.default.json';
import { DEFAULT_CONFIG } from '../../types/config';
import type { DccTool } from '../../types/dcc-tools';
import maya from './dcc-maya.json';

const sources: Record<DccTool['id'], typeof maya> = { 'zion-maya': maya };
const OFFLINE = '无法连接工具发布服务。请连接工作室内网或 VPN 后刷新版本。';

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

// 仅在主进程使用内置的工作室存储配置。短时下载地址不传给渲染进程，也不跟随重定向。
async function* request(tool: DccTool, key: string, limit: number, timeout = 15_000): AsyncGenerator<Buffer> {
  const endpoint = new URL(minio.endpoint);
  if (endpoint.origin !== DEFAULT_CONFIG.minio.endpoint || !endpoint.hostname.startsWith('10.') ||
      minio.bucket !== DEFAULT_CONFIG.minio.bucket) {
    throw new Error('工作室内网发布地址不匹配，请更新 Hub。');
  }
  const client = new Client({
    endPoint: endpoint.hostname, port: Number(endpoint.port), useSSL: endpoint.protocol === 'https:',
    accessKey: minio.accessKey, secretKey: minio.secretKey, region: 'us-east-1',
  });
  const object = sources[tool.id].prefix + '/' + key;
  const url = await client.presignedGetObject(minio.bucket, object, 60);
  if (new URL(url).origin !== endpoint.origin) throw new Error('无效的内网下载地址');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeout) })
    .catch(() => { throw new Error(OFFLINE); });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error(`内网发布文件不可用（HTTP ${response.status}），请刷新或联系工具管理员。`);
  }
  let size = 0;
  const stream = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) throw new RangeError('发布文件超出预期大小');
      yield chunk;
    }
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new Error(OFFLINE);
  }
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
): Promise<void> {
  const hash = createHash('sha256');
  let size = 0;
  async function* chunks() {
    for await (const chunk of request(tool, `v${version}/${asset.name}`, asset.size, 20 * 60_000)) {
      size += chunk.length;
      hash.update(chunk);
      onBytes(chunk.length);
      yield chunk;
    }
  }
  await pipeline(chunks(), createWriteStream(file, { flags: 'wx' }));
  if (size !== asset.size || hash.digest('hex') !== asset.sha256) {
    throw new Error(`${asset.name} 下载校验失败`);
  }
  // 离线安装程序会再校验一次，校验值只取自已验签清单。
  await writeFile(file + '.sha256', `${asset.sha256}  ${asset.name}\n`, { flag: 'wx' });
}
