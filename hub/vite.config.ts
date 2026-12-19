/** @file Build the local hub panel with no third-party browser requests. */
import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';
import { productHead } from './web/product-head.ts';

export default defineConfig({
  root: 'web',
  plugins: [preact(), productHead('hub')],
  build: { outDir: '../dist/web', emptyOutDir: true, target: 'es2022' },
  server: {
    host: '127.0.0.1',
    port: 5174,
    proxy: { '/api': 'http://127.0.0.1:3000', '/health': 'http://127.0.0.1:3000' },
  },
});
