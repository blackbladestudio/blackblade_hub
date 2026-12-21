# BlackBlade Hub

工作室统一工作台，用于集中管理游戏/编辑器启动、Jenkins / Horde / UGS 等研发工具入口、HordeAgent 生命周期管理，并支持一键环境配置。基于 Electron + TypeScript 构建。

## 功能概览

| 区域 | 功能 | 说明 |
|------|------|------|
| **Launch** | 启动游戏 / 编辑器 | 配置 exe 路径后一键启动 |
| **Launch** | 生产工具 | 自定义工具列表，快速启动任意 exe / 脚本 |
| **Studio** | BUILDER | 浏览、搜索已发布站点；在默认浏览器打开站点、发布新站点或管理自己的站点 |
| **Pipeline** | Jenkins | 打开 Jenkins Web UI |
| **Pipeline** | Horde | 打开 Horde Web UI |
| **Pipeline** | UGS | 打开 UGS（支持 URL 或本地路径） |
| **Toolbox** | 环境配置 | 一键执行工作站环境配置脚本 |
| **Toolbox** | HordeAgent 管理 | 安装 / 启动 / 停止 / 查看状态 |
| **Toolbox** | Unreal Toolbox | 从 Horde 一键下载安装 |
| **Toolbox** | DCC Tool | 打开美术工具目录，搜索工具、查看版本，确认后安装或更新 |

---

## 架构设计

### 技术栈

| 层 | 技术 | 说明 |
|----|------|------|
| 运行时 | Electron 33 | Chromium + Node.js 桌面容器 |
| 语言 | TypeScript 5 | 全栈类型安全 |
| 主进程编译 | tsc | `src/main/` + `src/preload/` → `dist/` (CommonJS) |
| 渲染进程打包 | esbuild | `src/renderer/` → `dist/renderer/app.js` (单文件 bundle) |
| 打包分发 | electron-builder | NSIS 安装包 / 解压版 |

### 进程模型

```
┌─────────────────────────────────────────────────────┐
│  Main Process (Node.js)                             │
│  src/main/index.ts                                  │
│  ├─ config.ts         配置文件读写                    │
│  ├─ utils.ts          路径解析（dev/prod 自适应）      │
│  └─ ipc/              IPC Handler 模块               │
│     ├─ config.ts      get-config / save-config       │
│     ├─ launch.ts      launch-app / open-url          │
│     ├─ script.ts      run-script（流式日志）           │
│     ├─ horde.ts       HordeAgent 状态/启停            │
│     └─ window.ts      窗口最小化/最大化/关闭           │
├─────────────────────────────────────────────────────┤
│  Preload (contextBridge)                            │
│  src/preload/index.ts                               │
│  暴露 window.studioHub API，类型由 StudioHubAPI 约束  │
├─────────────────────────────────────────────────────┤
│  Renderer Process (Chromium)                        │
│  src/renderer/app.ts                                │
│  ├─ modules/launch.ts       启动游戏/编辑器/工具      │
│  ├─ modules/pipeline.ts     Pipeline 卡片交互         │
│  ├─ modules/toolbox.ts      HordeAgent + Toolbox     │
│  ├─ modules/config-modal.ts 配置面板                  │
│  ├─ modules/log-panel.ts    脚本日志面板               │
│  └─ utils.ts                toast / status / escHtml  │
└─────────────────────────────────────────────────────┘
```

### 类型系统

`src/types/` 定义主进程与渲染进程之间的类型契约：

- **`config.ts`** — `AppConfig`、`ToolEntry` 接口 + `DEFAULT_CONFIG` 常量
- **`ipc.ts`** — `StudioHubAPI`（preload 暴露给 renderer 的完整 API 签名）、`ScriptResult`、`LaunchResult`、`HordeAgentStatus`、`ScriptLogMessage`

Preload 和 Renderer 都引用同一份类型定义，确保 IPC 通信两端类型一致。

---

## 项目结构

```
studio_hub/
├── package.json                # Electron 项目配置 + electron-builder
├── tsconfig.json               # TypeScript 配置（main + preload）
├── .npmrc                      # npm 镜像源
├── scripts/
│   └── build.mjs               # 构建脚本（tsc + esbuild + 静态资源拷贝）
├── src/
│   ├── types/                  # 共享类型定义
│   │   ├── config.ts           #   AppConfig / ToolEntry / DEFAULT_CONFIG
│   │   └── ipc.ts              #   StudioHubAPI / ScriptResult / ...
│   ├── main/                   # Electron 主进程
│   │   ├── index.ts            #   应用入口 + 窗口创建
│   │   ├── config.ts           #   配置文件管理（bootstrap / load / save）
│   │   ├── utils.ts            #   resolvePath（dev/prod 路径自适应）
│   │   └── ipc/                #   IPC Handler 模块
│   │       ├── index.ts        #     registerAllHandlers() 注册入口
│   │       ├── config.ts       #     配置读写
│   │       ├── launch.ts       #     启动应用 / 打开URL / 文件选择
│   │       ├── script.ts       #     脚本执行 + 日志流
│   │       ├── horde.ts        #     HordeAgent 管理
│   │       └── window.ts       #     窗口控制
│   ├── preload/                # Preload 脚本
│   │   └── index.ts            #   contextBridge → window.studioHub
│   ├── renderer/               # 渲染进程
│   │   ├── index.html          #   HTML 结构（纯标记，无内联脚本）
│   │   ├── styles.css          #   全部样式
│   │   ├── app.ts              #   入口：初始化模块 + 加载配置 + 渲染
│   │   ├── utils.ts            #   UI 工具函数
│   │   ├── tsconfig.json       #   渲染进程独立 TS 配置（IDE 用）
│   │   └── modules/            #   功能模块
│   │       ├── launch.ts       #     Launch 区域
│   │       ├── pipeline.ts     #     Pipeline 卡片
│   │       ├── toolbox.ts      #     Toolbox（HordeAgent / Unreal Toolbox）
│   │       ├── config-modal.ts #     配置面板
│   │       └── log-panel.ts    #     日志面板
│   └── config.default.json     # 默认配置模板
├── tools/                      # 内置 PowerShell 工具脚本
│   ├── horde_config.ps1        #   Horde 服务器连接参数
│   ├── install_horde_agent.ps1 #   HordeAgent 安装
│   ├── initialize_horde_agent.ps1  # HordeAgent 初始化
│   ├── install_unreal_toolbox.ps1  # Unreal Toolbox 安装
│   └── setup_agent_environment.ps1 # 工作站环境一键配置
├── dist/                       # 构建产物（git ignored）
└── dist-package/               # electron-builder 输出（git ignored）
```

---

## 快速开始

### 环境要求

- Node.js >= 18
- npm >= 9
- Windows x64（目标运行环境）

### 开发调试

```powershell
cd studio_hub
npm install
npm run dev          # 编译 + 启动 Electron
```

### P4V 关联飞书

在工作室内网或 VPN 下，先使用当前 Windows 账号打开过一次 P4V，保存工作并退出 P4V 后，在 **Toolbox → P4V 关联飞书** 选择安装。再次点击可更新、修复或卸载。若菜单由旧版安装包或手工安装，首次管理时可点击更新来登记版本。安装后在 P4V 的 Pending 或 Submitted 中右键一条编号 CL，选择「关联飞书工作项」。成员需要已配置飞书项目和 P4 账号映射。

Hub 2.3.0 起通过工作室内网获取下载授权，直接从 GitHub Releases 读取签名清单，用户确认后才下载并校验对应版本的 EXE。安装包不随 Hub 分发。发布与签名步骤见 blackblade_p4v_extension 仓库，安装操作按当前用户执行。成员需要能访问 GitHub 下载域名，无需 GitHub 账号。后续插件独立发布。更换发布公钥需要先升级 Hub。

### DCC Tool

Hub 2.1.4 起，进入目录或点击「刷新版本」时，Hub 先验证内网签名清单，再读取 [ZionDCCTools 最新正式版](https://github.com/blackbladestudio/ZionDCCTools/releases/latest) 的核心包清单。两者中版本较高的生效，同版优先内网。GitHub 不可用时会提示并显示内网版本，不会降级。安装脚本和首次安装所需的 LegacyHH 始终来自内网。

连接工作室内网或 VPN 后，在 **Toolbox → DCC Tool** 中按软件或工具名搜索。当前提供 Windows Maya 2022+ 的 **ZionDCCTools**。无需登录 GitHub 或配置令牌，安装、更新或修复都需要单独确认。

- 如果最新版本显示「不可用」，请检查内网或 VPN 连接后点击「刷新版本」。离线时仍可查看本机版本。
- 安装前保存工作并关闭 Maya。新安装默认使用 `BlackBladeHub.exe` 所在目录下的 `ZionDCCTools`。点击「更改…」选择其他本地文件夹，Hub 会自动补上 `ZionDCCTools` 子目录。以卡片上显示的完整路径为准。若 Hub 目录无写入权限，请选择可写的文件夹。
- 核心包、首次下载的 LegacyHH 和临时下载文件都使用所选位置。后续更新沿用安装位置，已有的 LegacyHH 不会重复下载。Hub 升级或卸载会保留工具目录。
- 旧版安装在 `%LOCALAPPDATA%\BlackBlade\ZionDCCTools` 的工具仍可原地更新。选择「恢复默认」或「更改…」后，点击「安装到新位置」并确认才会改装。Hub 会重新注册 Maya 模块并保留旧文件。确认新位置正常后再自行清理旧副本。
- 确认后 Hub 固定本次下载版本，核对大小和 SHA-256。公开核心包使用该版本的 GitHub 清单和配套校验文件，内网资源使用签名清单，安装脚本另有内置摘要校验。安装后请重启 Maya，从 **ZionTools** 菜单使用。收藏、热键等用户数据位于 `maya\ZionTools_UserData`。

#### 发布 Maya 工具内网版本

1. 日常核心包由 ZionDCCTools 的 Actions 自动发布，无需同步到内网。仅更新内网基线时，在仓库外准备完整的内部 `release.json`、核心和 LegacyHH 的 ZIP 及配套 `.sha256`、已审核的 `install_zion_dcc_tools.ps1`。公开清单只包含核心包，不能直接用于内网签名。内部资源与私钥禁止提交到公开仓库或附到 Release。
2. 在持有发布密钥的 Windows 账户下用 PowerShell 7.2+ 运行 `./scripts/sign-dcc-release.ps1 -ReleaseDir <目录>`。脚本校验完整包并使用当前用户的 Windows CNG 密钥签署原始清单，生成 `latest.json`。Hub 信任的公钥、脚本摘要和内网目录前缀见 `src/main/services/dcc-maya.json`。
3. 将六个原始文件上传到工作室 MinIO 对应前缀下的 `v<版本号>/` 新目录。回读确认摘要一致后，最后上传前缀下的 `latest.json`。保留旧版本目录，确保已确认的下载可完成。使用 Hub 刷新验证最新版本。
4. 常规工具升级无需重新发布 Hub。更换安装脚本时需要审核原始脚本和用于中文路径的 UTF-8 临时副本，分别更新 `installerSha256` 和 `utf8InstallerSha256`。脚本或签名密钥变更时先发布兼容的客户端，再切换内网版本。

### 仅编译（不启动）

```powershell
npm run build        # tsc + esbuild → dist/
```

### 启动已编译的应用

```powershell
npm start            # 直接 electron .（需先 build）
```

---

## 构建产物

### 解压版

```powershell
npm run pack
# 输出: dist-package/win-unpacked/
```

### NSIS 安装包

```powershell
npm run dist
# 输出: dist-package/BlackBlade Hub Setup x.x.x.exe
```

### 绿色版 zip

```powershell
npm run pack
powershell -ExecutionPolicy Bypass -File make-zip.ps1
```

---

## 构建流程

`npm run build` 执行 `scripts/build.mjs`，依次完成：

1. **tsc** — 编译 `src/main/` + `src/preload/` + `src/types/` → `dist/`（CommonJS 模块）
2. **esbuild** — 打包 `src/renderer/app.ts` → `dist/renderer/app.js`（browser bundle）
3. **复制静态资源** — `index.html`、`styles.css`、`config.default.json` → `dist/`

electron-builder 打包时：
- `dist/**/*` 进入 app.asar
- `tools/` 作为 `extraResources` 放在 `resources/tools/`（可执行脚本不能放在 asar 内）

---

## 配置说明

### 配置路径

| 场景 | 路径 |
|------|------|
| 运行时（用户数据） | `%APPDATA%\BlackBlade Hub\config.json` |
| 默认模板（内置） | `src/config.default.json` → 编译后 `dist/config.default.json` |

### 首次启动行为

1. 检查 `%APPDATA%\BlackBlade Hub\config.json` 是否存在
2. 不存在 → 从内置 `config.default.json` 复制一份到用户目录
3. 加载时合并：`DEFAULT_CONFIG ← config.default.json ← 用户 config.json`

### 配置字段

| 字段 | 类型 | 说明 |
|------|------|------|
| `gameExe` | 文件路径 | 游戏可执行文件 |
| `editorExe` | 文件路径 | 编辑器可执行文件 |
| `tools` | `ToolEntry[]` | 自定义生产工具列表 `[{label, path}]` |
| `jenkins` | URL | Jenkins 访问地址 |
| `horde` | URL | Horde 访问地址 |
| `ugs` | URL 或路径 | UGS 入口 |
| `envScript` | 文件路径 | 环境配置脚本（.ps1 / .bat / .cmd） |
| `hordeAgentScript` | 文件路径 | HordeAgent 安装脚本（默认内置） |

---

## 扩展指南：添加新工具

Hub 的设计目标是持续为项目提供更多工具入口。添加一个新工具模块的典型步骤：

### 1. 定义 IPC 接口（如需后端逻辑）

在 `src/types/ipc.ts` 中添加返回类型，并在 `StudioHubAPI` 接口中声明新方法：

```typescript
// src/types/ipc.ts
export interface StudioHubAPI {
  // ... 现有方法
  myNewTool(): Promise<{ success: boolean; data?: string }>;
}
```

### 2. 实现主进程 Handler

创建 `src/main/ipc/my-new-tool.ts`：

```typescript
import { ipcMain } from 'electron';

export function registerMyNewToolHandlers(): void {
  ipcMain.handle('my-new-tool', async () => {
    // 实现逻辑
    return { success: true, data: 'hello' };
  });
}
```

在 `src/main/ipc/index.ts` 中注册：

```typescript
import { registerMyNewToolHandlers } from './my-new-tool';

export function registerAllHandlers(getMainWindow) {
  // ... 现有注册
  registerMyNewToolHandlers();
}
```

### 3. 更新 Preload

在 `src/preload/index.ts` 的 `api` 对象中添加方法：

```typescript
myNewTool: () => ipcRenderer.invoke('my-new-tool'),
```

### 4. 添加渲染进程模块

创建 `src/renderer/modules/my-new-tool.ts`：

```typescript
import { toast, setStatus } from '../utils';

export function initMyNewTool(): void {
  document.getElementById('card-my-tool')!.addEventListener('click', handleClick);
}

async function handleClick(): Promise<void> {
  const result = await window.studioHub.myNewTool();
  toast(result.success ? '成功' : '失败');
}
```

在 `src/renderer/app.ts` 中初始化：

```typescript
import { initMyNewTool } from './modules/my-new-tool';
// ... 在 DOMContentLoaded 回调中
initMyNewTool();
```

### 5. 添加 HTML 卡片

在 `src/renderer/index.html` 对应区域添加 UI 元素（Pipeline / Toolbox zone）。

### 6. 编译验证

```powershell
npm run dev
```

---

## 分发指南

### 绿色版（推荐内网分发）

1. `npm run pack`
2. `powershell -ExecutionPolicy Bypass -File make-zip.ps1`
3. 上传 `dist-package/` 产物至内网软件门户
4. 用户解压后直接运行 `BlackBlade Hub.exe`

### 预置配置（批量部署）

将统一的 `config.json` 复制到目标机器的 `%APPDATA%\BlackBlade Hub\config.json`，用户首次启动即拥有完整配置。

### 代码签名

```powershell
signtool sign /f cert.pfx /p PASSWORD /tr http://timestamp.example.com/tsa /td SHA256 /fd SHA256 "dist-package\win-unpacked\BlackBlade Hub.exe"
```

---

## 常见问题

**Q: 启动提示 "node 无法识别"？**
确保 Node.js 在系统 PATH 中。

**Q: 点击 Pipeline / Toolbox 卡片无反应？**
检查配置面板中对应路径是否已填写且文件存在。

**Q: 配置保存后不生效？**
配置写入 `%APPDATA%\BlackBlade Hub\config.json`，不是项目源码目录。

**Q: 修改默认 URL（Jenkins / Horde）？**
编辑 `src/config.default.json` 后重新 `npm run pack`。

**Q: tools/ 脚本在打包后无法执行？**
`tools/` 通过 `extraResources` 打包到 `resources/tools/`，不在 asar 内。`resolvePath()` 会在 `app.isPackaged` 时自动切换到 `process.resourcesPath`。

### Hub 自动更新

从 v2.4.0 起，Windows 安装版会在启动时以及每 2 小时通过 [GitHub 最新正式版](https://github.com/blackbladestudio/blackblade_hub/releases/latest) 检查更新。默认后台下载，失败后从 5 分钟开始逐步延长重试间隔，最长 2 小时。公开仓库无需令牌。

- Hub 在前台时不会自动重启。最小化或收到托盘满 5 分钟，且没有正在处理的同步、安装或脚本任务时，Hub 才会尝试静默安装。托盘菜单「退出」也会应用已就绪的更新，随后保持退出。关机和注销不会主动触发安装。
- 「设置 → Hub 自动更新」可分别控制检查、下载、空闲安装和恢复窗口状态。关闭自动检查或下载会同时暂停无人值守安装。关闭窗口恢复后，空闲安装完成后保持退出。
- 右上角始终保留检查和重试入口。手动确认后会使用已验证的下载，退出 Hub 并重新启动。静默安装仅支持当前用户的标准安装，可保留自定义路径。其他部署方式请从正式版页面下载升级。
- 升级 v2.3.2 客户端时仍需手动确认一次。Maya 工具集继续单独在 DCC Tool 中更新。

#### 发布维护

工作流生成 `hub-update.json` 和安装包。发布任务用 GitHub Actions Secret `HUB_UPDATE_SIGNING_KEY_V1` 签署版本、文件名、字节数、SHA-256 和发布说明。验签使用 `src/main/services/hub-signing-key.json` 中的 Ed25519 公钥。该签名只用于 Hub 更新清单，不是 Windows Authenticode 签名。保护有权修改 Actions 和发布标签的账号，轮换密钥前需先下发兼容新公钥的客户端。

客户端在下载和安装前核对文件，助手在退出前备份 Hub 程序文件，跳过同级的 DCC 和用户目录。如安装程序返回失败会尝试恢复备份，并停止自动重试该摘要。已下载文件和备份位于用户数据目录下的 `hub-updates`，启动时清理超过一天的旧下载。
