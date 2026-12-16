import { DCC_ACTIONS, DCC_TOOLS, dccDownloadSize, type DccTool } from '../../types/dcc-tools';
import type { DccToolStatus } from '../../types/ipc';
import { toast } from '../utils';

function createCard(tool: DccTool, template: HTMLTemplateElement) {
  const card = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
  const local = card.querySelector<HTMLElement>('.dcc-local')!;
  const latest = card.querySelector<HTMLElement>('.dcc-latest')!;
  const message = card.querySelector<HTMLElement>('.dcc-message')!;
  const progress = card.querySelector('progress')!;
  const install = card.querySelector<HTMLButtonElement>('.dcc-install')!;
  const repo = `https://github.com/${tool.repository}`;
  let status: DccToolStatus | undefined;
  let installing = false;

  card.querySelector('.dcc-name')!.textContent = tool.name;
  card.querySelector('.dcc-mark')!.textContent = tool.host[0];
  card.querySelector('.dcc-description')!.textContent = tool.description;
  card.querySelector('.dcc-requirements')!.textContent = tool.requirements;
  card.querySelector('.dcc-repository')!.addEventListener('click', () => open(repo));
  card.querySelector('.dcc-release')!.addEventListener('click', () => open(repo + '/releases/latest'));

  async function open(url: string): Promise<void> {
    try {
      if (await window.studioHub.openUrl(url)) return;
    } catch {
      // 与主进程通信失败时也提示用户。
    }
    toast('无法打开 GitHub，请稍后重试');
  }

  function render(): void {
    local.textContent = status?.installedVersion ? 'v' + status.installedVersion : status ? '未安装' : '未知';
    latest.textContent = status?.latestVersion ? 'v' + status.latestVersion : '不可用';
    install.disabled = !status?.action;
    if (status?.action) {
      install.textContent = `${DCC_ACTIONS[status.action]} · ${dccDownloadSize(status.downloadBytes)}`;
    } else {
      install.textContent = status?.latestVersion ? '无需更新' : '暂不可用';
    }
    message.classList.toggle('error', !status || !!status.error);
    message.textContent = !status ? '版本检查失败，请刷新重试。'
      : status.error || (status.includesLegacy && status.action ? '本次下载包含 LegacyHH 资源包。' : '');
  }

  async function refresh(): Promise<void> {
    if (installing) return;
    install.disabled = true;
    install.textContent = '检查中…';
    status = await window.studioHub.getDccToolStatus(tool.id).catch(() => undefined);
    render();
  }

  install.addEventListener('click', async () => {
    if (installing || !status?.action || !status.latestVersion) return;
    installing = true;
    install.disabled = true;
    try {
      const result = await window.studioHub.installDccTool(tool.id, status.latestVersion);
      if (!result) return;
      if (!result.success) throw new Error(result.error || '安装失败，请重试。');
      status = { ...status, installedVersion: status.latestVersion, action: null };
      render();
      message.textContent = tool.afterInstall;
      toast(`${tool.name} v${status.installedVersion} 安装完成`);
    } catch (error) {
      message.classList.add('error');
      message.textContent = error instanceof Error ? error.message : '安装失败，请刷新后重试。';
    } finally {
      installing = false;
      progress.hidden = true;
      install.disabled = !status.action;
    }
  });

  function updateProgress(label: string, percent: number): void {
    message.classList.remove('error');
    message.textContent = `${label} · ${percent}%`;
    progress.hidden = false;
    progress.value = percent;
  }

  return { tool, card, refresh, updateProgress };
}

export function initDccTool(): void {
  const home = document.querySelector('main')!;
  const page = document.getElementById('dcc-page')!;
  const entry = document.getElementById('card-dcc-tool')!;
  const back = document.getElementById('dcc-back')!;
  const search = page.querySelector<HTMLInputElement>('#dcc-search')!;
  const refresh = page.querySelector<HTMLButtonElement>('#dcc-refresh')!;
  const summary = document.getElementById('dcc-status')!;
  const template = page.querySelector<HTMLTemplateElement>('#dcc-card-template')!;
  const cards = DCC_TOOLS.map(tool => createCard(tool, template));
  document.getElementById('dcc-grid')!.append(...cards.map(({ card }) => card));

  function filter(): void {
    const query = search.value.trim().toLowerCase();
    let count = 0;
    for (const { tool, card } of cards) {
      card.hidden = ![tool.name, tool.host, tool.requirements, tool.description].join(' ').toLowerCase().includes(query);
      if (!card.hidden) count++;
    }
    summary.textContent = count ? `${count} 个工具` : '没有匹配的工具。';
  }

  async function checkVersions(): Promise<void> {
    if (refresh.disabled) return;
    refresh.disabled = true;
    try {
      await Promise.all(cards.map(item => item.refresh()));
    } finally {
      refresh.disabled = false;
    }
  }

  function close(): void {
    page.classList.add('page-hidden');
    home.inert = false;
    entry.focus({ preventScroll: true });
  }

  entry.addEventListener('click', () => {
    home.inert = true;
    page.classList.remove('page-hidden');
    search.value = '';
    filter();
    back.focus();
    void checkVersions();
  });
  back.addEventListener('click', close);
  page.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !(event.target === search && search.value)) close();
  });
  search.addEventListener('input', filter);
  refresh.addEventListener('click', checkVersions);
  window.studioHub.onDccToolProgress(({ id, label, percent }) => {
    cards.find(item => item.tool.id === id)?.updateProgress(label, percent);
  });
}
