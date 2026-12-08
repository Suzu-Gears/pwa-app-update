import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { pwaAppUpdate } from '../../dist/vite.js';
import { configs } from './configs.mjs';

const { base, config } = configs[process.env.FIXTURE_CONFIG ?? 'all'];

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base,
  logLevel: 'warn',
  define: { __FIXTURE_CONFIG__: JSON.stringify(config) },
  plugins: [pwaAppUpdate({ config, appVersion: '1.0.0' })],
});
