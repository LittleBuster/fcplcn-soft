'use strict';

const { join } = require('node:path');
const { open, unlink } = require('node:fs/promises');
const { pipeline } = require('node:stream/promises');
const { cameraArchiveDownloadFilename } = require('./generated/cameras.cjs');

const scheme = 'fcplcn-camera';

// hls.js resolves fragment names relative to the playlist. Only allow the viewer's media
// through this in-process scheme. The main process supplies the actual HTTPS origin.
async function mediaResponse(cloud, request) {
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
        'Content-Type': response.headers.get('content-type'),
        'Content-Length': response.headers.get('content-length'),
      },
    });
  } catch (error) {
    const status = error.status >= 400 && error.status < 600 ? error.status : 502;
    return new Response(null, { status, headers });
  }
}

// Never trust the renderer with a filesystem path. Reserve the name atomically, including
// when two different windows or a previous download already used the same clip name.
async function saveRecording(response, directory) {
  const name = /^attachment; filename="([^"]+)"$/.exec(
    response.headers.get('content-disposition'),
  )?.[1];
  try {
    if (!cameraArchiveDownloadFilename(name)) throw new Error('Invalid recording name');
    for (let copy = 0; copy < 1000; copy++) {
      const filename = copy ? name.slice(0, -3) + ' (' + copy + ').ts' : name;
      const path = join(directory, filename);
      let file;
      try {
        file = await open(path, 'wx', 0o600);
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        throw error;
      }
      try {
        await pipeline(response.body, file.createWriteStream());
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
