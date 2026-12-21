import { net } from 'electron';

// 使用系统证书信任链访问内网，GitHub App 令牌只保留在服务端。
const root = 'https://inner.blackblade.com/hub-releases/';
const cdn = 'https://release-assets.githubusercontent.com';

export async function releaseAsset(plugin: string, file: string, limit: number,
    request: typeof net.request = net.request.bind(net)): Promise<Buffer> {
  if (!/^[a-z0-9-]+$/.test(plugin) ||
      !/^(?:latest\.json|v\d+\.\d+\.\d+\/[A-Za-z0-9_-]+\.exe)$/.test(file) ||
      !Number.isSafeInteger(limit) || limit < 1) throw new Error('无效的插件下载请求。');
  const url = root + plugin + '/' + file;
  const deadline = Date.now() + 30000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await download(request, url, limit, Math.max(1,deadline-Date.now()));
    } catch (error) {
      if (!(error instanceof NetworkInterrupted) || attempt >= 2 || Date.now() + 1000 >= deadline) {
        throw new Error('插件下载失败，请检查工作室内网或 VPN 和 GitHub 连接后重试。');
      }
      await new Promise(resolve => setTimeout(resolve, 300 * (attempt+1)));
    }
  }
}

class NetworkInterrupted extends Error {}

function download(request: typeof net.request, url: string, limit: number, timeout: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const req = request({
      url, redirect:'manual', credentials:'omit',
      cache:'no-store', referrerPolicy:'no-referrer',
    });
    let redirected = false;
    let done = false;
    const timer = setTimeout(fail,timeout);
    function fail(reason?: unknown) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // 重试临时连接中断，保留严格的域名、证书、状态码和大小检查。
      const temporary = reason instanceof Error &&
        /net::ERR_(?:CONNECTION_CLOSED|CONNECTION_RESET|TIMED_OUT|NETWORK_CHANGED)\b/.test(reason.message);
      reject(temporary ? new NetworkInterrupted() : new Error());
      req.abort();
    }
    req.on('error',fail);
    req.on('redirect',(status,method,location) => {
      try {
        const target = new URL(location);
        if (redirected || status !== 302 || method !== 'GET' || target.origin !== cdn ||
            target.username || target.password) return fail();
        redirected = true;
        req.followRedirect();
      } catch { fail(); }
    });
    req.once('response',res => {
      res.on('error',fail);
      res.on('aborted',fail);
      if (res.statusCode !== 200 || Number(res.headers['content-length']) > limit) return fail();
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data',(chunk:Buffer) => {
        if (done) return;
        size += chunk.length;
        if (size > limit) return fail();
        chunks.push(chunk);
      });
      res.once('end',() => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(Buffer.concat(chunks,size));
      });
    });
    req.end();
  });
}
