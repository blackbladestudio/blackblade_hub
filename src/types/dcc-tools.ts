export const DCC_TOOLS = [
  {
    id: 'zion-maya',
    name: 'ZionDCCTools',
    host: 'Maya',
    requirements: 'Maya 2022+ · Windows',
    description: '动画、相机、布料和毛发导出工具',
    repository: 'blackbladestudio/ZionDCCTools',
    afterInstall: '安装完成。重启 Maya 后，在顶部菜单打开 ZionTools。',
  },
] as const;

export type DccTool = typeof DCC_TOOLS[number];

export const DCC_ACTIONS = { install: '安装', update: '更新', repair: '修复' };

export function dccDownloadSize(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}
