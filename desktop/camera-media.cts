/**
 * @file camera-media.cts
 * @brief Streaming and archive downloads in the main process.
 */
'use strict';
import type { Cloud } from './cloud.cts';

const { join }: typeof import('node:path') = require('node:path');
const { open, unlink }: typeof import('node:fs/promises') = require('node:fs/promises');
const { pipeline }: typeof import('node:stream/promises') = require('node:stream/promises');
const { cameraArchiveDownloadFilename } = require('./generated/cameras.cjs');

const scheme = 'fcplcn-camera';

// hls.js resolves fragment names relative to the playlist. Only allow the viewer's media
// through this in-process scheme. The main process supplies the actual HTTPS origin.
/** @brief Serve a validated media request through the private protocol. */
async function mediaResponse(cloud: Cloud, request: Request) {
  const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
  try {
    const url = new URL(request.url);
    if (
      url.protocol !== scheme + ':' ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      !url.pathname.startsWith('/camera-streams/') ||
      request.method !== 'GET'
    )
      return new Response(null, { status: 403, headers });
    const response = await cloud.cameraMedia(url.hostname, url.pathname, request.signal);
    return new Response(response.body, {
      headers: {
        ...headers,
        'Content-Type': response.headers.get('content-type')!,
        'Content-Length': response.headers.get('content-length')!,
      },
    });
  } catch (error) {
    const code = (error as { status: number }).status;
    const status = code >= 400 && code < 600 ? code : 502;
    return new Response(null, { status, headers });
  }
}

// Never trust the renderer with a filesystem path. Reserve the name atomically, including
// when two different windows or a previous download already used the same clip name.
/** @brief Save a complete clip under a free name in the downloads folder. */
async function saveRecording(response: Response, directory: string) {
  const name = /^attachment; filename="([^"]+)"$/.exec(
    response.headers.get('content-disposition') ?? '',
  )?.[1];
  try {
    if (!name || !cameraArchiveDownloadFilename(name)) throw new Error('Invalid recording name');
    for (let copy = 0; copy < 1000; copy++) {
      const filename = copy ? name.slice(0, -3) + ' (' + copy + ').ts' : name;
      const path = join(directory, filename);
      let file;
      try {
        file = await open(path, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      try {
        await pipeline(
          response.body! as import('node:stream/web').ReadableStream<Uint8Array>,
          file.createWriteStream(),
        );
        return filename;
      } catch (error) {
        await file.close().catch(() => {});
        await unlink(path).catch(() => {});
        throw error;
      }
    }
    throw new Error('Recording name in use');
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
}

module.exports = { scheme, mediaResponse, saveRecording };
