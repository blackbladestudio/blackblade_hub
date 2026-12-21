// 主进程仅接受预设插件和文件名。私有仓库的令牌始终由内网服务持有。
const root = 'https://inner.blackblade.com/hub-releases/';
const cdn = 'https://release-assets.githubusercontent.com';

export async function releaseAsset(plugin: string, file: string, limit: number): Promise<Buffer> {
  if (!/^[a-z0-9-]+$/.test(plugin) ||
      !/^(?:latest\.json|v\d+\.\d+\.\d+\/[A-Za-z0-9_-]+\.exe)$/.test(file) ||
      !Number.isSafeInteger(limit) || limit < 1) throw new Error('无效的插件下载请求。');
  const signal = AbortSignal.timeout(30000);
  try {
    const response = await fetch(root + plugin + '/' + file, {
      redirect:'manual', credentials:'omit',  signal,
    });
    let asset = response;
    if (response.status === 302) {
      await response.body?.cancel();
      const target = new URL(response.headers.get('location') || '');
      if (target.origin !== cdn || target.username || target.password) throw new Error();
      asset = await fetch(target, {redirect:'error',credentials:'omit',signal});
    }
    if (asset.status !== 200 || !asset.body || Number(asset.headers.get('content-length')) > limit) {
      await asset.body?.cancel();
      throw new Error();
    }
    const reader = asset.body.getReader();
    const chunks: Uint8Array[] = [];
    let count = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) return Buffer.concat(chunks, count);
        count += chunk.value.length;
        if (count > limit) throw new Error();
        chunks.push(chunk.value);
      }
    } finally {
      await reader.cancel().catch(()=>{});
    }
  } catch {
    throw new Error('插件下载失败，请检查工作室内网或 VPN 和 GitHub 连接后重试。');
  }
}
