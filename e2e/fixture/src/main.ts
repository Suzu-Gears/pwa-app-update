import './style.css';
import { createAppUpdater, type AppUpdateConfig } from '../../../dist/index.js';

declare const __BUILD_STAMP__: string;
declare const __APP_VERSION__: string;
declare const __FIXTURE_CONFIG__: AppUpdateConfig;

const updater = createAppUpdater({
  ...__FIXTURE_CONFIG__,
  buildStamp: __BUILD_STAMP__,
  appVersion: __APP_VERSION__,
  base: import.meta.env.BASE_URL,
  dev: import.meta.env.DEV,
});

(window as unknown as { fixture: unknown }).fixture = { stamp: __BUILD_STAMP__, updater, lazy: () => import('./lazy') };
document.querySelector('#label')!.textContent = updater.runningVersionLabel;
updater.start();
