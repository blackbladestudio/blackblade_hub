export function initHubUpdater(): void {
  const button = document.getElementById('btn-check-update') as HTMLButtonElement;
  const label = document.getElementById('hub-update-label')!;
  let installingVersion = '';
  let checked = '';

  function display(text: string, title = text, available = false): void {
    label.textContent = text;
    button.title = checked ? title + '\n上次检查：' + checked : title;
    button.classList.toggle('available', available);
    button.style.removeProperty('--download-progress');
  }

  function markChecked() {
    checked = new Date().toLocaleString('zh-CN', { hour12: false });
  }

  function current(version: string) {
    display('已是最新 · v' + version, '点击检查 Hub 更新');
  }

  async function check(manual: boolean) {
    if (button.disabled) return;
    button.disabled = true;
    display('检查中…');
    try {
      const status = await window.studioHub.updaterCheck();
      if (status.error) throw new Error(status.error);
      markChecked();
      const info = status.updateInfo;
      if (!status.available || !info) {
        current(status.currentVersion);
        if (manual) alert('当前已是最新版本 v' + status.currentVersion);
        return;
      }
      const prompt = '更新 Hub 至 v' + info.version;
      display(prompt, '发现新版本，点击检查并更新 Hub', true);
      if (!manual || !confirm([prompt + '？Hub 将退出并在更新后重新启动。', info.notes].filter(Boolean).join('\n\n'))) return;
      display('正在下载安装包…');
      installingVersion = info.version;
      const result = await window.studioHub.updaterDownloadAndInstall(info.version);
      if (!result.success) throw new Error(result.error || '下载安装包失败');
      display('安装程序已启动', '点击重新检查 Hub 更新');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      display('重试 Hub 更新', message);
      if (manual) alert('Hub 更新失败，请重试。\n' + message);
    } finally {
      installingVersion = '';
      button.disabled = false;
    }
  }

  button.addEventListener('click', () => void check(true));
  window.studioHub.onHubUpdate(event => {
    if (button.disabled && !(event.phase === 'downloading' && event.version === installingVersion)) return;
    if (event.phase === 'error') {
      display('重试 Hub 更新', '后台更新未完成，点击重试');
      return;
    }
    if (event.phase === 'downloading') {
      if (!event.percent) markChecked();
      display('正在下载 · ' + event.percent + '%', '正在下载 Hub v' + event.version);
      button.style.setProperty('--download-progress', event.percent + '%');
    } else if (event.phase === 'ready') {
      const hint = event.autoInstall ? '最小化或收起到托盘，空闲 5 分钟后自动安装。' : '';
      display('已下载 v' + event.version, hint + '点击可立即安装。', true);
    } else {
      markChecked();
      if (event.phase === 'current') current(event.version);
      else display('更新 Hub 至 v' + event.version, '点击检查并更新 Hub', true);
    }
  });
}
