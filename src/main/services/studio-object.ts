import { Readable } from 'node:stream';
import { Client } from 'minio';
import { minio } from '../../config.default.json';
import { DEFAULT_CONFIG } from '../../types/config';

const OFFLINE = '无法连接工具发布服务。请连接工作室内网或 VPN 后刷新版本。';

// 仅在主进程使用内置的工作室存储配置。短时下载地址不传给渲染进程，也不跟随重定向。
export async function* studioObject(object: string, limit: number, timeout = 15_000): AsyncGenerator<Buffer> {
  const endpoint = new URL(minio.endpoint);
  if (endpoint.origin !== DEFAULT_CONFIG.minio.endpoint || !endpoint.hostname.startsWith('10.') ||
      minio.bucket !== DEFAULT_CONFIG.minio.bucket) {
    throw new Error('工作室内网发布地址不匹配，请更新 Hub。');
  }
  const client = new Client({
    endPoint: endpoint.hostname, port: Number(endpoint.port), useSSL: endpoint.protocol === 'https:',
    accessKey: minio.accessKey, secretKey: minio.secretKey, region: 'us-east-1',
  });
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
