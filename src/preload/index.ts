import { contextBridge, ipcRenderer } from 'electron';
import type { StudioHubAPI } from '../types/ipc';

const api: StudioHubAPI = {
  getConfig: () => ipcRenderer.invoke('get-config'),
  saveConfig: (config) => ipcRenderer.invoke('save-config', config),
  openUrl: (url) => ipcRenderer.invoke('open-url', url),
  listBuilderSites: () => ipcRenderer.invoke('builder:list-sites'),
  openBuilderSite: (slug) => ipcRenderer.invoke('builder:open-site', slug),
  openBuilderWorkspace: (action) => ipcRenderer.invoke('builder:open-workspace', action),
  runScript: (scriptPath) => ipcRenderer.invoke('run-script', scriptPath),
  launchApp: (appPath) => ipcRenderer.invoke('launch-app', appPath),
  selectFile: (defaultPath) => ipcRenderer.invoke('select-file', defaultPath),
  selectUproject: () => ipcRenderer.invoke('select-uproject'),
  launchEditor: (uprojectPath) => ipcRenderer.invoke('launch-editor', uprojectPath),
  onScriptLog: (callback) => {
    ipcRenderer.on('script-log', (_e, msg) => callback(msg));
  },
  getHordeAgentStatus: () => ipcRenderer.invoke('get-horde-agent-status'),
  startHordeAgent: () => ipcRenderer.invoke('start-horde-agent'),
  stopHordeAgent: () => ipcRenderer.invoke('stop-horde-agent'),
  getBbCliStatus: () => ipcRenderer.invoke('get-bb-cli-status'),
  runBbCliCommand: (args: string[]) => ipcRenderer.invoke('run-bb-cli-command', args),
  onBbCliOutput(callback) {
    ipcRenderer.on('bb-cli-output', (_e, msg) => callback(msg));
  },
  getP4vPluginStatus: () => ipcRenderer.invoke('p4v-feishu:status'),
  manageP4vPlugin: () => ipcRenderer.invoke('p4v-feishu:manage'),
  getAssetHiveStatus: () => ipcRenderer.invoke('assethive:get-status'),
  getAssetHiveRelease: () => ipcRenderer.invoke('assethive:get-release'),
  installAssetHive: () => ipcRenderer.invoke('assethive:install'),
  launchAssetHive: () => ipcRenderer.invoke('assethive:launch'),
  getDccToolStatus: (id, choice) => ipcRenderer.invoke('dcc-tool:status', id, choice),
  installDccTool: (id, version, installDir) => ipcRenderer.invoke('dcc-tool:install', id, version, installDir),
  onDccToolProgress: (callback) => {
    ipcRenderer.on('dcc-tool:progress', (_e, progress) => callback(progress));
  },
  winMinimize: () => ipcRenderer.send('win-minimize'),
  winMaximize: () => ipcRenderer.send('win-maximize'),
  winClose: () => ipcRenderer.send('win-close'),

  // Launcher
  launcherGetManifest: () => ipcRenderer.invoke('launcher:get-manifest'),
  launcherGetState: () => ipcRenderer.invoke('launcher:get-state'),
  launcherGetDefaultVariant: () => ipcRenderer.invoke('launcher:get-default-variant'),
  launcherSetDefaultVariant: (variant) => ipcRenderer.invoke('launcher:set-default-variant', variant),
  launcherInstall: (variant, objectKey) => ipcRenderer.invoke('launcher:install', variant, objectKey),
  launcherCheckPatch: variant => ipcRenderer.invoke('launcher:check-patch', variant),
  launcherInstallPatch: (variant, hash) => ipcRenderer.invoke('launcher:install-patch', variant, hash),
  launcherRemovePatch: (variant, hash) => ipcRenderer.invoke('launcher:remove-patch', variant, hash),
  launcherLaunch: (variant) => ipcRenderer.invoke('launcher:launch', variant),
  launcherUninstall: (variant) => ipcRenderer.invoke('launcher:uninstall', variant),
  launcherTestConnection: () => ipcRenderer.invoke('launcher:test-connection'),
  launcherSelectInstallDir: () => ipcRenderer.invoke('launcher:select-install-dir'),
  launcherOpenInstallDir: (variant) => ipcRenderer.invoke('launcher:open-install-dir', variant),
  launcherCheckRunning: (variant) => ipcRenderer.invoke('launcher:check-running', variant),
  launcherStop: (variant) => ipcRenderer.invoke('launcher:stop', variant),
  launcherCheckUpdates: (variant, objectKey) => ipcRenderer.invoke('launcher:check-updates', variant, objectKey),
  launcherSyncVariant: (variant, objectKey) => ipcRenderer.invoke('launcher:sync-variant', variant, objectKey),
  onLauncherProgress(callback) {
    ipcRenderer.on('launcher-progress', (_e, progress) => callback(progress));
  },
  onLauncherUpdateAvailable(callback) {
    ipcRenderer.on('launcher-update-available', (_e, updates) => callback(updates));
  },
  launcherForceCheckUpdates: (variant, objectKey) =>
    ipcRenderer.invoke('launcher:force-check-updates', variant, objectKey),
  launcherAbortInstall: () => ipcRenderer.invoke('launcher:abort-install'),

  // Updater
  onHubUpdate: callback => { ipcRenderer.on('updater:status', (_event, data) => callback(data)); },
  updaterCheck: () => ipcRenderer.invoke('updater:check'),
  updaterDownloadAndInstall: version => ipcRenderer.invoke('updater:download-and-install', version),

  // UGS
  ugsCheckInstalled: () => ipcRenderer.invoke('ugs:check-installed'),
  ugsLaunch: () => ipcRenderer.invoke('ugs:launch'),
  ugsOpenDownload: () => ipcRenderer.invoke('ugs:open-download'),
  ugsDownloadAndInstall: () => ipcRenderer.invoke('ugs:download-and-install'),
  ugsSyncProject: (uprojectPath: string) => ipcRenderer.invoke('ugs:sync-project', uprojectPath),
  ugsListWorkspaces: (params) => ipcRenderer.invoke('ugs:list-workspaces', params),
  p4AutoFill: (uprojectPath) => ipcRenderer.invoke('p4:auto-fill', uprojectPath),
};

contextBridge.exposeInMainWorld('studioHub', api);
