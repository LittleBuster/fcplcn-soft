/** @file static_assets_checks.cts @brief Verify the real module graph, compression and cache boundaries. */
'use strict';
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const http: typeof import('node:http') = require('node:http');
const zlib: typeof import('node:zlib') = require('node:zlib');
const fs: typeof import('node:fs') = require('node:fs');
const os: typeof import('node:os') = require('node:os');
const path: typeof import('node:path') = require('node:path');
const { spawnSync }: typeof import('node:child_process') = require('node:child_process');
const { createStaticAssets, matchesEtag } = require('../../simulator/static_assets.cts');

/** @brief Exercise byte-level HTTP results without a fetch client's automatic decompression. */
async function checkStaticAssets({
  createMock,
}: {
  createMock: import('../../simulator/service.cts').CreateMock;
}) {
  const repository = path.resolve(__dirname, '../../..');
  const web = path.join(repository, 'firmware/web');
  const productPath = path.join(repository, 'config/product.json');
  const product = JSON.parse(fs.readFileSync(productPath, 'utf8'));
  const productTitle = `<title>${product.name} — ${product.fullName}</title>`;
  const rawIndex = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
  assert.ok(rawIndex.includes(productTitle), 'The source title is legible to static link previews');
  assert.doesNotMatch(rawIndex, /__PRODUCT_(?:FULL_)?NAME__/);
  const mock = createMock();
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const port = (mock.server.address() as import('node:net').AddressInfo).port;
  const get = (route: string, headers = {}) =>
    new Promise<{
      status?: number;
      headers: import('node:http').IncomingHttpHeaders;
      body: Buffer;
    }>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: route, headers }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (data) => chunks.push(data));
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      });
      req.on('error', reject);
    });
  try {
    const index = await get('/', { 'Accept-Encoding': 'identity' });
    assert.equal(index.status, 200);
    assert.equal(index.headers['cache-control'], 'no-cache');
    assert.ok(index.body.toString().includes(productTitle));
    assert.match(index.body.toString(), /<script type="module" src="\/app\.js\?v=[a-f0-9]{24}">/);
    const script = index.body.toString().match(/src="(\/app\.js\?v=[a-f0-9]{24})"/)![1];
    const version = script.split('=')[1];
    assert.ok(
      index.body
        .toString()
        .includes(`rel="icon" href="/favicon.svg?v=${version}" type="image/svg+xml"`),
    );
    const favicon = await get(`/favicon.svg?v=${version}`, { 'Accept-Encoding': 'identity' });
    assert.equal(favicon.status, 200);
    assert.equal(favicon.headers['content-type'], 'image/svg+xml');
    assert.deepEqual(favicon.body, fs.readFileSync(path.join(web, 'favicon.svg')));
    const identity = await get(script, { 'Accept-Encoding': 'identity' });
    const compressed = await get(script, { 'Accept-Encoding': 'gzip' });
    assert.equal(compressed.headers['content-encoding'], 'gzip');
    assert.deepEqual(zlib.gunzipSync(compressed.body), identity.body);
    assert.notEqual(identity.headers.etag, compressed.headers.etag);
    assert.match(compressed.headers['cache-control']!, /immutable/);
    assert.equal(compressed.headers.vary, 'Accept-Encoding');
    assert.match(identity.body.toString(), new RegExp(`from './modules/core.js\\?v=${version}'`));
    const module = await get(`/modules/core.js?v=${version}`, { 'Accept-Encoding': 'gzip' });
    assert.equal(module.status, 200);
    assert.match(module.headers['content-type']!, /javascript/);
    assert.ok(zlib.gunzipSync(module.body).includes(Buffer.from('export function createCoreUI')));
    assert.equal((await get('/modules/missing.js')).status, 404);
    assert.equal((await get('/app.js?v=old')).status, 404);
    assert.equal((await get('/app.js?v=')).status, 404);
    assert.equal((await get(`/app.js?v=${version}&v=old`)).status, 404);
    const excluded = await get(script, { 'Accept-Encoding': 'gzip;q=0, *;q=1' });
    assert.equal(excluded.headers['content-encoding'], undefined);
    assert.deepEqual(excluded.body, identity.body);
    assert.equal((await get(script, { 'Accept-Encoding': '*;q=0' })).status, 406);
    const cached = await get(script, {
      'Accept-Encoding': 'gzip',
      'If-None-Match': `W/${compressed.headers.etag}`,
    });
    assert.equal(cached.status, 304);
    assert.equal(cached.body.length, 0);
    assert.equal(
      (await get(script, { 'Accept-Encoding': 'gzip', 'If-None-Match': identity.headers.etag }))
        .status,
      200,
    );
    assert.equal((await get('/', { 'If-None-Match': index.headers.etag })).status, 304);
    assert.equal(matchesEtag('"a,*,b"', '"actual"'), false);
    assert.equal((await get('/api/v1/config')).headers['cache-control'], 'no-store');

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fcplcn-static-build-'));
    try {
      const alternateProduct = path.join(directory, 'product.json');
      fs.writeFileSync(
        alternateProduct,
        JSON.stringify({ name: 'A & B', fullName: '<Controller>' }),
      );
      const themed = createStaticAssets({ directory: web, productPath: alternateProduct });
      let rendered = '';
      themed.serve(
        { method: 'GET', url: '/', headers: {} },
        {
          /** @brief Accept the response headers while the test captures the rendered body. */
          writeHead() {},
          /** @brief Capture the transformed HTML response for assertions about product identity. */
          end(body: Buffer) {
            rendered = body.toString();
          },
        },
      );
      assert.ok(rendered.includes('<title>A &amp; B — &lt;Controller&gt;</title>'));
      assert.match(rendered, /data-product-text="name">A &amp; B<\/h1>/);
      assert.match(rendered, /data-product-text="fullName">&lt;Controller&gt;<\/p>/);

      const files = ['first.h', 'second.h'].map((name) => path.join(directory, name));
      for (const file of files) {
        const result = spawnSync(
          'python3',
          [path.join(repository, 'firmware/tools/embed_web.py'), web, productPath, file],
          { encoding: 'utf8' },
        );
        assert.equal(result.status, 0, result.stderr);
      }
      assert.deepEqual(
        fs.readFileSync(files[0]),
        fs.readFileSync(files[1]),
        'Embedded assets are byte-deterministic',
      );
      assert.match(
        fs.readFileSync(files[0], 'utf8'),
        new RegExp(`web_asset_version\\[\\] = "${version}"`),
      );
      assert.match(fs.readFileSync(files[0], 'utf8'), /"\/favicon\.svg", "image\/svg\+xml"/);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  } finally {
    mock.controllers.close();
    mock.server.closeAllConnections();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}
module.exports = { checkStaticAssets };
