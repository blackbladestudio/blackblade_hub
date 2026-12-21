import { registerP4vPlugin } from './p4v-feishu';
import { BrowserWindow } from 'electron';
import { registerConfigHandlers } from './config';
import { registerWindowHandlers } from './window';
import { registerLaunchHandlers } from './launch';
import { registerScriptHandlers } from './script';
import { registerHordeHandlers } from './horde';
import { registerLauncherHandlers } from './launcher';
import { registerUgsHandlers } from './ugs';
import { registerUpdaterHandlers } from './updater';
import { registerBbCliHandlers } from './bb_cli';
import { registerAssetHiveHandlers } from './assethive';
import { registerDccToolHandlers } from './dcc-tool';
import { registerBuilderHandlers } from './builder';

export function registerAllHandlers(getMainWindow: () => BrowserWindow | null,
    install: Parameters<typeof registerUpdaterHandlers>[0]): void {
  registerConfigHandlers();
  registerWindowHandlers(getMainWindow);
  registerLaunchHandlers(getMainWindow);
  registerScriptHandlers(getMainWindow);
  registerHordeHandlers();
  registerLauncherHandlers(getMainWindow);
  registerUgsHandlers();
  registerUpdaterHandlers(install, getMainWindow);
  registerBbCliHandlers(getMainWindow);
  registerAssetHiveHandlers(getMainWindow);
  registerDccToolHandlers();
  registerP4vPlugin();
  registerBuilderHandlers();
}
