/** @file Exercise the ONVIF driver against simulated cameras and pin the RTSP reply boundary. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { cameraPlaylistSegments } from '../shared/cameras.js';
import {
  captureCamera,
  isCameraLanHost,
  listCameraChannels,
  probeOnvifCamera,
} from '../server/cameras/capture.js';
import {
  RtspReplyGuard,
  boundedJpeg,
  captureRtsp,
  startDemoHlsCapture,
} from '../server/cameras/capture-rtsp.js';

const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEsAAQEAAAAAAAAAAAAAAAAAAAAEAQEAAAAAAAAAAAAAAAAAAAAGEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAEAAQAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AlAIxx//Z',
  'base64',
);
const host = Object.values(networkInterfaces())
  .flat()
  .find((address) => address && isCameraLanHost(address.address))?.address;
const wrap = (xml: string) =>
  `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body>${xml}</s:Body></s:Envelope>`;
const needsFfmpeg =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 1000 }).status === 0
    ? false
    : 'FFmpeg is required';

test('only private IPv4 literals are eligible camera hosts', () => {
  for (const address of ['192.168.3.2', '10.1.1.1', '172.16.0.2', '172.31.0.2'])
    assert.equal(isCameraLanHost(address), true);
  for (const address of [
    '127.0.0.1',
    '0x7f000001',
    '169.254.169.254',
    '8.8.8.8',
    '172.32.0.1',
    '100.64.0.1',
    'fd00::7',
    'camera.local',
    '192.168.0.1:80',
  ])
    assert.equal(isCameraLanHost(address), false);
});

test(
  'ONVIF discovery recognises media capability only and never sends configured credentials',
  { skip: host ? false : 'A private IPv4 interface is required' },
  async (t) => {
    let response: 'media' | 'device' | 'auth' = 'media';
    const endpoint = createServer(async (request, reply) => {
      try {
        const parts = [];
        for await (const part of request) parts.push(part);
        const requestBody = Buffer.concat(parts).toString('utf8');
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/onvif/device_service');
        assert.equal(request.headers.authorization, undefined);
        assert.match(requestBody, /<tds:Category>Media<\/tds:Category>/);
        assert.ok(!requestBody.includes('<wsse:UsernameToken>'));
        if (response === 'auth')
          reply.writeHead(401, { 'WWW-Authenticate': 'Basic realm="site"' }).end();
        else
          reply.end(
            wrap(
              '<GetCapabilitiesResponse><Capabilities>' +
                (response === 'media' ? '<Media><XAddr>/custom/media</XAddr></Media>' : '') +
                '</Capabilities></GetCapabilitiesResponse>',
            ),
          );
      } catch (error) {
        t.diagnostic(String(error));
        reply.writeHead(500).end();
      }
    });
    await new Promise<void>((resolve) => endpoint.listen(0, host, resolve));
    t.after(() => new Promise<void>((resolve) => endpoint.close(() => resolve())));
    const address = endpoint.address();
    assert.ok(address && typeof address !== 'string');
    const probe = () => probeOnvifCamera(host!, address.port, AbortSignal.timeout(550));
    assert.equal(await probe(), true);
    response = 'device';
    assert.equal(await probe(), false);
    response = 'auth';
    await assert.rejects(probe());
  },
);

test(
  'a replacement live encoder appends segments with a discontinuity and preserves old segment IDs',
  { skip: needsFfmpeg },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-hls-restart-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const manifest = join(directory, 'index.m3u8');

    async function runUntil(accept: (playlist: Buffer) => boolean): Promise<Buffer> {
      const controller = new AbortController();
      const capture = startDemoHlsCapture(directory, controller.signal).catch(
        (error: unknown) => error,
      );
      try {
        for (let attempt = 0; attempt < 70; attempt++) {
          const playlist = await readFile(manifest).catch(() => undefined);
          if (playlist && accept(playlist)) return playlist;
          await delay(100);
        }
        assert.fail('The live encoder never produced the expected playlist');
      } finally {
        controller.abort();
        assert.equal(await capture, controller.signal.reason);
      }
    }

    const before = cameraPlaylistSegments(
      await runUntil((data) => cameraPlaylistSegments(data).length >= 2),
    );
    const last = before.at(-1)!;
    const oldVideo = await readFile(join(directory, last));
    const abandoned = join(directory, 'segment-99999999.ts.tmp');
    await writeFile(abandoned, Buffer.alloc(0));
    const after = await runUntil((data) =>
      cameraPlaylistSegments(data).some((name) => name > last),
    );
    const restarted = cameraPlaylistSegments(after);
    assert.ok(restarted.includes(last));
    assert.ok(restarted.at(-1)! > last);
    assert.match(after.toString(), new RegExp(last + '\\n#EXT-X-DISCONTINUITY\\n'));
    assert.deepEqual(await readFile(join(directory, last)), oldVideo);
    await assert.rejects(readFile(abandoned), { code: 'ENOENT' });
  },
);

test(
  'ONVIF devices expose named profiles and authenticate the requested JPEG with HTTP Digest',
  { skip: host ? false : 'A private IPv4 interface is required' },
  async (t) => {
    const user = 'camera<&';
    const password = 'pass<&?#';
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
      try {
        requests.push(req.url!);
        if (req.method === 'GET') {
          assert.equal(req.url, '/snapshot?channel=1&size=small');
          const auth = req.headers.authorization;
          if (!auth) {
            res
              .writeHead(401, {
                'WWW-Authenticate':
                  'Digest realm="Camera, Inc.", nonce="fixture", algorithm=SHA-256, qop="auth,auth-int"',
              })
              .end();
            return;
          }
          const parameters = Object.fromEntries(
            [...auth.matchAll(/([\w-]+)=(?:"([^"]+)"|([^, ]+))/g)].map(
              ([, key, quoted, literal]) => [key, quoted ?? literal],
            ),
          );
          const hash = (value: string) => createHash('sha256').update(value).digest('hex');
          assert.equal(parameters.username, user);
          assert.equal(parameters.uri, req.url);
          const a1 = hash(`${user}:Camera, Inc.:${password}`);
          const a2 = hash(`GET:${req.url}`);
          assert.equal(
            parameters.response,
            hash(`${a1}:fixture:00000001:${parameters.cnonce}:auth:${a2}`),
          );
          res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(jpeg);
          return;
        }

        const parts = [];
        for await (const part of req) parts.push(part);
        const body = Buffer.concat(parts).toString('utf8');
        const nonce = /<wsse:Nonce[^>]+>([^<]+)<\/wsse:Nonce>/.exec(body)?.[1];
        const created = /<wsu:Created>([^<]+)<\/wsu:Created>/.exec(body)?.[1];
        assert.ok(nonce && created);
        const digest = createHash('sha1')
          .update(Buffer.from(nonce, 'base64'))
          .update(created)
          .update(password)
          .digest('base64');
        assert.ok(body.includes(`>${digest}</wsse:Password>`));
        assert.match(body, /<wsse:Username>camera&lt;&amp;<\/wsse:Username>/);

        if (req.url === '/onvif/device_service') {
          res.end(
            wrap(
              '<GetCapabilitiesResponse><Capabilities><Media><XAddr>/custom/media</XAddr></Media></Capabilities></GetCapabilitiesResponse>',
            ),
          );
        } else if (body.includes('<trt:GetProfiles>')) {
          assert.equal(req.url, '/custom/media');
          res.end(
            wrap(
              '<GetProfilesResponse><Profiles token="channel&amp;1"><Name>Вход &amp;\n\tдвор</Name></Profiles></GetProfilesResponse>',
            ),
          );
        } else if (body.includes('<trt:GetStreamUri>')) {
          // A JPEG remains available when this camera is configured with ONVIF snapshots only.
          assert.equal(req.url, '/custom/media');
          assert.match(body, /<trt:ProfileToken>channel&amp;1<\/trt:ProfileToken>/);
          res.writeHead(400).end();
        } else {
          assert.equal(req.url, '/custom/media');
          assert.match(body, /<trt:ProfileToken>channel&amp;1<\/trt:ProfileToken>/);
          res.end(
            wrap(
              '<GetSnapshotUriResponse><MediaUri><Uri>/snapshot?channel=1&amp;size=small</Uri></MediaUri></GetSnapshotUriResponse>',
            ),
          );
        }
      } catch (error) {
        // Make a mock assertion failure visible to the client and the test runner.
        t.diagnostic(String(error));
        res.writeHead(500).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const camera = {
      host: host!,
      username: user,
      password,
      onvifPort: address.port,
      channel: 'channel&1',
    };
    assert.deepEqual(await listCameraChannels(camera), [{ id: 'channel&1', name: 'Вход & двор' }]);
    assert.deepEqual(await captureCamera(camera), jpeg);
    assert.deepEqual(requests, [
      '/onvif/device_service',
      '/custom/media',
      '/onvif/device_service',
      '/custom/media',
      '/custom/media',
      '/snapshot?channel=1&size=small',
      '/snapshot?channel=1&size=small',
    ]);
  },
);

test(
  'ONVIF camera-supplied snapshot URLs cannot reach other addresses or follow redirects',
  { skip: host ? false : 'A private IPv4 interface is required' },
  async (t) => {
    let foreignRequests = 0;
    const foreign = createServer((_request, reply) => {
      foreignRequests++;
      reply.end(jpeg);
    });
    await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => foreign.close(() => resolve())));
    const external = foreign.address();
    assert.ok(external && typeof external !== 'string');
    const wrongUrl = `http://127.0.0.1:${external.port}/foreign`;
    let redirect = false;
    const cameraServer = createServer((request, reply) => {
      if (request.url === '/onvif/device_service') {
        reply.end(
          wrap(
            '<GetCapabilitiesResponse><Capabilities><Media><XAddr>/different/media</XAddr></Media></Capabilities></GetCapabilitiesResponse>',
          ),
        );
      } else if (request.url === '/snapshot') {
        reply.writeHead(302, { Location: wrongUrl }).end();
      } else if (request.headers['content-type']?.includes('/GetSnapshotUri')) {
        const url = redirect ? '/snapshot' : wrongUrl;
        reply.end(
          wrap(
            `<GetSnapshotUriResponse><MediaUri><Uri>${url}</Uri></MediaUri></GetSnapshotUriResponse>`,
          ),
        );
      } else reply.writeHead(400).end();
      request.resume();
    });
    await new Promise<void>((resolve) => cameraServer.listen(0, host, resolve));
    t.after(() => new Promise<void>((resolve) => cameraServer.close(() => resolve())));
    const address = cameraServer.address();
    assert.ok(address && typeof address !== 'string');
    const camera = {
      host: host!,
      username: '',
      password: '',
      onvifPort: address.port,
      channel: 'one',
    };
    await assert.rejects(() => captureCamera(camera), /за пределами настроенного подключения/);
    redirect = true;
    await assert.rejects(() => captureCamera(camera), /запросила перенаправление/);
    assert.equal(foreignRequests, 0);
  },
);

test(
  'photo quality preserves a 4K frame or scales it to the selected limit',
  { skip: needsFfmpeg },
  async () => {
    const result = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=3840x2160',
        '-frames:v',
        '1',
        '-threads',
        '1',
        '-c:v',
        'mjpeg',
        '-q:v',
        '2',
        '-f',
        'image2pipe',
        'pipe:1',
      ],
      { timeout: 5000 },
    );
    assert.equal(result.status, 0, String(result.stderr));
    const original = result.stdout;
    const signal = AbortSignal.timeout(6000);
    assert.equal(await boundedJpeg(original, signal, { quality: 'high' }), original);

    const maxBytes = Math.floor(original.length * 0.8);
    const constrained = await boundedJpeg(original, signal, { quality: 'high', maxBytes });
    assert.ok(constrained.length <= maxBytes);
    const medium = await boundedJpeg(original, signal, { quality: 'medium' });
    const low = await boundedJpeg(original, signal, { quality: 'low' });
    for (const [image, dimensions] of [
      [constrained, '3840x2160'],
      [medium, '1280x720'],
      [low, '640x360'],
    ] as const) {
      const probe = spawnSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-f',
          'mjpeg',
          '-i',
          'pipe:0',
          '-show_entries',
          'stream=width,height',
          '-of',
          'csv=p=0:s=x',
        ],
        { input: image, encoding: 'utf8', timeout: 2000 },
      );
      assert.equal(probe.stdout?.trim(), dimensions, String(probe.stderr));
    }
  },
);

test('the RTSP relay preserves fragmented media, blocks redirects and rejects unsolicited server commands', async () => {
  const response = Buffer.from('RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: 3\r\n\r\nabc');
  const interleaved = Buffer.from([36, 0, 0, 4, 3, 0, 0, 42]);
  const expected = Buffer.concat([response, interleaved, response]);
  const stream = Readable.from([
    expected.subarray(0, 2),
    expected.subarray(2, 67),
    expected.subarray(67),
  ]).pipe(new RtspReplyGuard());
  const frames = [];
  for await (const frame of stream) frames.push(frame);
  assert.deepEqual(Buffer.concat(frames), expected);

  for (const malicious of [
    'RTSP/1.0 302 Found\r\nLocation: rtsp://another.invalid/camera\r\n\r\n',
    'REDIRECT rtsp://another.invalid/camera RTSP/1.0\r\nCSeq: 2\r\n\r\n',
    'RTSP/1.0 200 OK\r\nContent-Length: 0\r\nContent-Length: 100\r\n\r\n',
    'RTSP/1.0 200 OK\r\nContent-Length : 100\r\n\r\n',
    'RTSP/1.0 200 OK\r\nServer: Mock\nContent-Length: 100\r\n\r\n',
  ]) {
    const guard = new RtspReplyGuard();
    guard.end(malicious);
    await assert.rejects(async () => {
      for await (const frame of guard) assert.fail(`Unexpected RTSP reply ${String(frame)}`);
    }, /недопустимый ответ RTSP/);
  }
});

test(
  'query authentication gives the FFmpeg camera request a zero-based path and encoded credentials',
  { skip: needsFfmpeg },
  async (t) => {
    let requestLine: string | undefined;
    const cameraServer = createTcpServer((socket) => {
      let request = '';
      socket.setEncoding('latin1');
      socket.on('data', (part) => {
        request += part;
        if (request.includes('\r\n\r\n')) {
          requestLine = request.split('\r\n', 1)[0];
          socket.end('RTSP/1.0 400 Bad Request\r\nCSeq: 1\r\n\r\n');
        }
      });
    });
    await new Promise<void>((resolve) => cameraServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => cameraServer.close(() => resolve())));
    const address = cameraServer.address();
    assert.ok(address && typeof address !== 'string');
    const target = new URL(`rtsp://127.0.0.1:${address.port}/stream0?profile=main`);
    const credentials = { username: 'operator+test', password: 'pass:?#&%' };
    await assert.rejects(() =>
      captureRtsp(target, credentials, AbortSignal.timeout(3000), 'query'),
    );
    assert.ok(requestLine);
    assert.match(requestLine, /^OPTIONS rtsp:\/\//);
    const requested = new URL(requestLine.split(' ')[1]);
    assert.equal(requested.pathname, '/stream0');
    assert.equal(requested.searchParams.get('profile'), 'main');
    assert.equal(requested.searchParams.get('username'), credentials.username);
    assert.equal(requested.searchParams.get('password'), credentials.password);
    assert.equal(requested.username, '');
    assert.equal(requested.password, '');
  },
);

test(
  'the HLS encoder keeps recently retired live segments playable and stops on cancellation',
  { skip: needsFfmpeg },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'fcplcn-hls-encoder-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const controller = new AbortController();
    const capture = startDemoHlsCapture(directory, controller.signal).catch(
      (error: unknown) => error,
    );
    try {
      let segment: string | undefined;
      for (let attempts = 0; attempts < 50 && !segment; attempts++) {
        const playlist = await readFile(join(directory, 'index.m3u8'), 'utf8').catch(() => '');
        segment = /^segment-\d{8}\.ts$/m.exec(playlist)?.[0];
        if (!segment) await delay(100);
      }
      assert.ok(segment);
      const bytes = await readFile(join(directory, segment));
      assert.ok(bytes.length >= 188);
      assert.equal(bytes.length % 188, 0);
      assert.equal(bytes[0], 0x47);
      let sequence = 0;
      for (let attempts = 0; attempts < 100 && sequence < 2; attempts++) {
        const playlist = await readFile(join(directory, 'index.m3u8'), 'utf8');
        sequence = Number(/^#EXT-X-MEDIA-SEQUENCE:(\d+)$/m.exec(playlist)?.[1] ?? 0);
        if (sequence < 2) await delay(100);
      }
      assert.ok(sequence >= 2, 'The segment fell out of the rolling playlist');
      assert.deepEqual(await readFile(join(directory, segment)), bytes);
    } finally {
      controller.abort();
      assert.equal(await capture, controller.signal.reason);
    }
  },
);
