import { toast, setStatus } from '../utils';

export function initP4vFeishu(): void {
  const card = document.getElementById('card-p4v-feishu') as HTMLButtonElement;
  const label = document.getElementById('desc-p4v-feishu')!;
  const dot = document.getElementById('dot-p4v-feishu')!;
  let revision = 0;
  const show = (text: string, state: string) => {
    label.textContent = text;
    dot.className = 'pipeline-status-dot ' + state;
  };
  async function refresh() {
    const request = ++revision;
    try {
      const item = await window.studioHub.getP4vPluginStatus();
      if (revision !== request) return;
      if (!item.installed) show('安装 v' + item.latest, 'warning');
      else if (item.update) show('更新至 v' + item.latest, 'warning');
      else show(item.local ? 'v' + item.local + ' · 管理' : '已安装 · 管理', 'ready');
    } catch {
      if (revision === request) show('检查失败 · 点击重试', 'error');
    }
  }
  card.onclick = async () => {
    if (card.disabled) return;
    ++revision;
    card.disabled = true;
    card.classList.add('installing');
    show('正在处理…', 'warning');
    try {
      const result = await window.studioHub.manageP4vPlugin();
      if (result.success) {
        setStatus('ok','就绪');
        toast('P4V 菜单已更新，重新打开 P4V 即可生效。');
      } else if (result.error) {
        toast(result.error);
        setStatus('error','插件操作失败');
      }
    } catch { toast('无法连接插件安装服务，请重试。'); }
    finally {
      card.disabled = false;
      card.classList.remove('installing');
      void refresh();
    }
  };
  void refresh();
}
