/**
 * @file tiles.cts
 * @brief Browser and Electron compilation for Home.
 */
'use strict';

const path: typeof import('node:path') = require('node:path');
const { readdirSync, rmSync, readFileSync }: typeof import('node:fs') = require('node:fs');
const { build }: typeof import('esbuild') = require('esbuild');

const { stripTypeScriptTypes }: typeof import('node:module') = require('node:module');
const root = path.resolve(__dirname, '..');
const hub = path.resolve(root, '../hub/web/src');
const cloud = path.resolve(root, '../cloud/web/src');
const bridged = new Set([path.join(hub, 'api'), path.join(hub, 'portal')]);

/** @brief Bundle a browser entry point with its scoped API adapter. */
function componentBundle(
  entry: string,
  bridge: string,
  options: import('esbuild').BuildOptions = {},
) {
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

/** @brief Compile the browser, main and preload bundles from clean output directories. */
async function buildTiles() {
  for (const dir of ['generated', 'renderer/generated']) {
    rmSync(path.join(root, dir), { recursive: true, force: true });
  }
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
    componentBundle('tiles/panels-plc.ts', 'tiles/panel-bridge.ts', {
      outfile: 'renderer/generated/panels-plc.js',
      loader: { '.svg': 'text' },
      format: 'iife',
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
    build({
      absWorkingDir: root,
      entryPoints: readdirSync(path.join(root, 'renderer'))
        .filter((name) => name.endsWith('.mts') && !name.endsWith('.d.mts'))
        .map((name) => 'renderer/' + name),
      outdir: 'renderer/generated',
      outExtension: { '.js': '.mjs' },
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
    }),
  ]);
  // Main imports the shared camera and cloud adapters built above. The sandboxed
  // preload is a single script and only requests Electron's built-in bridge.
  await build({
    absWorkingDir: root,
    entryPoints: ['main.cts', 'preload.cts'],
    outdir: 'generated',
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    external: ['electron', 'original-fs'],
    // A type-only export in .cts makes esbuild interpret module.exports as ESM.
    // Use the same type erasure as Node before bundling the CommonJS modules.
    plugins: [
      {
        name: 'node-commonjs',
        setup(builder) {
          builder.onLoad({ filter: /\.cts$/ }, ({ path }) => ({
            contents: stripTypeScriptTypes(readFileSync(path, 'utf8')),
            loader: 'js',
          }));
        },
      },
    ],
  });
}

if (require.main === module) buildTiles();
module.exports = buildTiles;
