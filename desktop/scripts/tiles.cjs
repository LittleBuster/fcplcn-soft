'use strict';

const path = require('node:path');
const { build } = require('esbuild');

const root = path.resolve(__dirname, '..');
const hub = path.resolve(root, '../hub/web/src');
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
