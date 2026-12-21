export function initHubUpdater(): void {
  const button = document.getElementById('btn-check-update') as HTMLButtonElement;
  const label = document.getElementById('hub-update-label')!;

  function display(text: string, title = text, available = false): void {
    label.textContent = text;
    button.title = title;
    button.classList.toggle('available', available);
  }

  async function check(manual: boolean) {
    if (button.disabled) return;
    button.disabled = true;
    display('检查中…');
    try {
      const status = await window.studioHub.updaterCheck();
      if (status.error) throw new Error(status.error);
      const info = status.updateInfo;
      if (!status.available || !info) {
        display('检查 Hub 更新', '当前版本 v' + status.currentVersion + '，点击重新检查');
        if (manual) alert('当前已是最新版本 v' + status.currentVersion);
        return;
      }
      const prompt = '更新 Hub 至 v' + info.version;
      display(prompt, '发现新版本，点击检查并更新 Hub', true);
      if (!manual || !confirm([prompt + '？', info.notes].filter(Boolean).join('\n\n'))) return;
      display('正在下载安装包…');
      const result = await window.studioHub.updaterDownloadAndInstall(info.version);
      if (!result.success) throw new Error(result.error || '下载安装包失败');
      display('安装程序已启动', '点击重新检查 Hub 更新');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      display('重试 Hub 更新', message);
      if (manual) alert('Hub 更新失败，请重试。\n' + message);
    } finally {
      button.disabled = false;
    }
  }

  button.addEventListener('click', () => void check(true));
  void check(false);
}
