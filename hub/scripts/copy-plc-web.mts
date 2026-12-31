/** @file Package the canonical PLC service panel for same-origin MQTT management through the hub. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';

import { fileURLToPath } from 'node:url';
import { readAsset } from '../../firmware/web/build.mts';

const source = new URL('../../firmware/web/', import.meta.url);
const destination = new URL('../dist/plc/', import.meta.url);
const product = JSON.parse(
  await readFile(new URL('../../config/product.json', import.meta.url), 'utf8'),
);
const assets = JSON.parse(await readFile(new URL('assets.json', source), 'utf8'));
const escape = (text: string) =>
  String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;');
const productText = { name: escape(product.name), fullName: escape(product.fullName) };
await mkdir(destination, { recursive: true });
for (const asset of assets) {
  if (
    typeof asset !== 'string' ||
    !/^[a-zA-Z0-9_./-]+$/.test(asset) ||
    asset.includes('..') ||
    asset.startsWith('/')
  )
    throw new Error('Unsafe PLC asset manifest entry');
  let text = readAsset(fileURLToPath(source), asset).toString('utf8');
  if (asset === 'index.html') {
    text = text
      .replace(
        /<title>[^<]*<\/title>/,
        () => `<title>${productText.name} — ${productText.fullName}</title>`,
      )
      .replace(
        /(data-product-text="(name|fullName)"\s*>)[^<]*/g,
        (_match, marker, key: keyof typeof productText) => marker + productText[key],
      );
    text = text.replace(
      '<head>',
      '<head>\n    <meta name="fcplcn-api-base" content="__FCPLCN_API_BASE__" />\n    <meta name="fcplcn-hub-embedded" content="true" />',
    );
    text = text
      .replace('href="/favicon.svg"', 'href="/plc-assets/favicon.svg"')
      .replace('href="/style.css"', 'href="/plc-assets/style.css"')
      .replace('src="/app.js"', 'src="/plc-assets/app.js"');
    text = text.replace(
      '</head>',
      '    <link rel="stylesheet" href="/plc-assets/hub-embedded.css" />\n  </head>',
    );
  }
  if (asset === 'app.js') text = `import './hub-embedded.js';\n${text}`;
  const target = new URL(asset, destination);
  await mkdir(new URL('./', target), { recursive: true });
  await writeFile(target, text);
}

// Keep the hub-only adapter as normal source files; PLC firmware does not package it.
for (const filename of ['hub-embedded.js', 'hub-embedded.css', 'notice-bridge.js']) {
  await writeFile(
    new URL(filename, destination),
    readAsset(fileURLToPath(new URL('../web/plc-embedded/', import.meta.url)), filename),
  );
}
console.log(`FCPLCn: packaged ${assets.length} PLC service assets and embedded adapter`);
