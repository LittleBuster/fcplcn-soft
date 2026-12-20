'use strict';

const path = require('node:path');
const { build } = require('esbuild');

const root = path.resolve(__dirname, '..');
const hub = path.resolve(root, '../hub/web/src');
const cloud = path.resolve(root, '../cloud/web/src');
const bridged = new Set([path.join(hub, 'api'), path.join(hub, 'portal')]);

function componentBundle(entry, bridge, options = {}) {
  return build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    treeShaking: true,
    minify: true,
    logLevel: 'info',
    plugins: [
      {
        name: 'desktop-tiles',
        setup(builder) {
          // All hooks and JSX, including the hub's components, must share one Preact.
          builder.onResolve({ filter: /^(preact(\/|$)|hls\.js$)/ }, (args) => ({
            path: require.resolve(args.path),
          }));
          builder.onResolve({ filter: /\/(api|portal)(\.[jt]s)?$/ }, (args) => {
            const file = path.resolve(args.resolveDir, args.path.replace(/\.[jt]s$/, ''));
            if (file === path.join(cloud, 'api'))
              return { path: path.join(root, 'tiles/cloud-bridge.ts') };
            if (bridged.has(file)) return { path: path.join(root, bridge) };
          });
        },
      },
    ],
    ...options,
  });
}

async function buildTiles() {
  await Promise.all([
    ...['admin', 'panels'].map((name) =>
      componentBundle('tiles/' + name + '.tsx', 'tiles/panel-bridge.ts', {
        outfile: 'renderer/generated/' + name + '.js',
        loader: { '.html': 'text', '.svg': 'text' },
        format: 'iife',
        globalName: 'page',
        banner: {
          js: 'export function mount(container, panelSession) { const cameraSession = panelSession;',
        },
        footer: { js: 'return page.mount(container, panelSession); }' },
      }),
    ),
    build({
      absWorkingDir: root,
      entryPoints: ['tiles/panels-plc.ts'],
      outfile: 'renderer/generated/panels-plc.js',
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      minify: true,
      define: { fetch: 'window.panelApi' },
    }),
    build({
      absWorkingDir: root,
      entryPoints: ['tiles/cloud-rules.ts'],
      outfile: 'generated/cloud.cjs',
      bundle: true,
      format: 'cjs',
      platform: 'node',
    }),
    componentBundle('tiles/index.tsx', 'tiles/bridge.ts', {
      outfile: 'renderer/generated/tiles.js',
    }),
    // Each mount owns its home, permissions and transport, even during asynchronous stream cleanup.
    componentBundle('tiles/cameras.tsx', 'tiles/camera-bridge.ts', {
      outfile: 'renderer/generated/cameras.js',
      format: 'iife',
      globalName: 'cameraPage',
      banner: { js: 'export function mountCameras(container, cameraSession) {' },
      footer: { js: 'return cameraPage.mount(container); }' },
    }),
    build({
      absWorkingDir: root,
      entryPoints: ['../hub/shared/cameras.ts'],
      outfile: 'generated/cameras.cjs',
      bundle: true,
      format: 'cjs',
      platform: 'node',
    }),
  ]);
}

if (require.main === module) buildTiles();
module.exports = buildTiles;
