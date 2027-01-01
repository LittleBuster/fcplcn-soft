/**
 * @file camera-downloads.test.ts
 * @brief Relay a complete camera archive file through multiple authenticated uploads.
 */
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { CAMERA_ARCHIVE_DOWNLOAD_CHUNK_BYTES } from '../../hub/shared/cameras.js';
import { CloudCameraDownloads } from '../server/camera-downloads.js';
import { CloudError } from '../server/errors.js';
import { deferred } from './deferred.js';

/** @brief Exercise archive transfer and cancellation using a test viewer. */
const testArchiveDownload = (name: string, revoke: boolean) =>
  test(name, { timeout: 10000 }, async (t) => {
    const relay = new CloudCameraDownloads();
    const opened = deferred<{
      transfer: ReturnType<CloudCameraDownloads['start']>;
      response: ServerResponse;
    }>();
    let authorized = true;
    const firstUpload = deferred<void>();
    const server = createServer(async (request, response) => {
      try {
        if (request.method === 'GET') {
          const transfer = relay.start(
            { homeId: 'home', hubId: 'hub', userId: 'viewer' },
            response,
            async () => {
              if (!authorized) throw new CloudError('Доступ к дому отозван', 403);
            },
          );
          opened.resolve({ transfer, response });
          const error = await transfer.done;
          if (error) throw error;
          return;
        }
        const { transfer } = await opened.promise;
        const ticket = request.headers.authorization?.slice('Bearer '.length) ?? '';
        const receiving = relay.receive(transfer.id, ticket, request);
        if (ticket === transfer.ticket) firstUpload.resolve();
        await receiving;
        response.writeHead(204).end();
      } catch (error) {
        if (!response.headersSent)
          response.writeHead(error instanceof CloudError ? error.statusCode : 500).end();
        else response.destroy();
      }
    });
    t.after(() => {
      relay.clear();
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/archive`;
    const downloaded = fetch(url).then(async (response) => ({
      status: response.status,
      headers: response.headers,
      bytes: Buffer.from(await response.arrayBuffer()),
    }));
    const { transfer, response } = await opened.promise;
    const first = new Uint8Array(CAMERA_ARCHIVE_DOWNLOAD_CHUNK_BYTES).fill(0x47);
    const last = Uint8Array.of(0x32, 0x11, 0x99);
    const size = first.length + last.length;
    const filename = 'FCPLCn-test-2026-12-11_12-00-00.ts';
    const send = (body: Uint8Array<ArrayBuffer>, offset: number, ticket = transfer.ticket) =>
      fetch(url, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + ticket,
          'Content-Type': 'video/mp2t',
          'X-FCPLCn-Archive-Name': filename,
          'X-FCPLCn-Archive-Size': String(size),
          'X-FCPLCn-Archive-Offset': String(offset),
        },
        body,
      });
    assert.equal((await send(last, 0, 'wrong ticket')).status, 403);
    const begin = send(first, 0);
    await firstUpload.promise;
    await delay(25);
    assert.equal(response.headersSent, false);

    transfer.approved();
    assert.equal((await begin).status, 204);
    if (revoke) {
      authorized = false;
      const interrupted = assert.rejects(downloaded);
      assert.equal((await send(last, first.length)).status, 403);
      await interrupted;
      assert.equal((await send(last, first.length)).status, 410);
      return;
    }
    assert.equal((await send(last, first.length)).status, 204);
    const result = await downloaded;
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('content-disposition'), `attachment; filename="${filename}"`);
    assert.equal(result.headers.get('content-length'), String(size));
    assert.deepEqual(result.bytes, Buffer.concat([first, last]));
    assert.equal((await send(last, first.length)).status, 410);
  });

testArchiveDownload(
  'Archive download waits for approval and preserves byte order across multiple uploads',
  false,
);
testArchiveDownload('An archive download stops after the browser loses access', true);
