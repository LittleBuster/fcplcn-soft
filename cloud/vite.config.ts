/**
 * @file vite.config.ts
 * @brief Build the public FCPLCn portal; all browser traffic stays on its own HTTPS origin.
 */
import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';
import { productHead } from '../hub/web/product-head.ts';

export default defineConfig({
  root: 'web',
  // Общий диалог обновления и корень панели должны использовать один экземпляр Preact.
  resolve: { dedupe: ['preact'] },
  plugins: [preact(), productHead('cloud')],
  build: { outDir: '../dist/web', emptyOutDir: true, target: 'es2022' },
  server: {
    host: '127.0.0.1',
    port: 5175,
    proxy: { '/api': 'http://127.0.0.1:4100', '/portal': 'http://127.0.0.1:4100' },
  },
});
