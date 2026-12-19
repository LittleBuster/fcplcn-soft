'use strict';

const path = require('node:path');
const { build } = require('esbuild');

const root = path.resolve(__dirname, '..');
const hub = path.resolve(root, '../hub/web/src');
const bridge = path.join(root, 'tiles/bridge.ts');
const bridged = new Set([path.join(hub, 'api'), path.join(hub, 'portal')]);

async function buildTiles() {
  await build({
    absWorkingDir: root,
    entryPoints: ['tiles/index.tsx'],
    outfile: 'renderer/generated/tiles.js',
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
          builder.onResolve({ filter: /^preact(\/|$)/ }, (args) => ({
            path: require.resolve(args.path),
          }));
          builder.onResolve({ filter: /\/(api|portal)(\.[jt]s)?$/ }, (args) => {
            const file = path.resolve(args.resolveDir, args.path.replace(/\.[jt]s$/, ''));
            if (bridged.has(file)) return { path: bridge };
          });
        },
      },
    ],
  });
}

if (require.main === module) buildTiles();
module.exports = buildTiles;
