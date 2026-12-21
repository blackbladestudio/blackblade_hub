export function initHubUpdater(): void {
  const button = document.getElementById('btn-check-update') as HTMLButtonElement;
  const label = document.getElementById('hub-update-label')!;
  let installingVersion = '';
  let readyVersion = '';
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
    readyVersion = '';
    display('已是最新 · v' + version, '点击检查 Hub 更新');
  }

  function offer(version: string) {
    if (readyVersion === version) display('已下载 · 安装 v' + version, '点击确认安装并重启 Hub。', true);
    else display('更新 Hub 至 v' + version, '点击查看更新说明并选择是否安装。', true);
  }

  async function check() {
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
        alert('当前已是最新版本 v' + status.currentVersion);
        return;
      }
      offer(info.version);
      installingVersion = info.version;
      const result = await window.studioHub.updaterDownloadAndInstall(info.version);
      if (result.cancelled) { offer(info.version); return; }
      if (!result.success) throw new Error(result.error || '下载安装包失败');
      display('安装程序已启动', '点击重新检查 Hub 更新');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      display('重试 Hub 更新', message);
      alert('Hub 更新失败，请重试。\n' + message);
    } finally {
      installingVersion = '';
      button.disabled = false;
    }
  }

  button.addEventListener('click', () => void check());
  window.studioHub.onHubUpdate(event => {
    if (event.phase === 'ready') readyVersion = event.version;
    else if (event.phase !== 'error') readyVersion = '';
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
      offer(event.version);
    } else {
      markChecked();
      if (event.phase === 'current') current(event.version);
      else offer(event.version);
    }
  });
}
