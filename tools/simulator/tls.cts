/**
 * @file tls.cts
 * @brief Generate short-lived TLS material for private simulator endpoints.
 */
'use strict';

const { execFileSync }: typeof import('node:child_process') = require('node:child_process');
const { readFileSync }: typeof import('node:fs') = require('node:fs');
const { join }: typeof import('node:path') = require('node:path');

// The CA is trusted only by the simulator's temporary Home process.
/** @brief Generate a temporary certificate trusted only by the simulator processes. */
function certificate(directory: string) {
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-days',
      '2',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'pipe' },
  );
  return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
}

module.exports = { certificate };
export type Certificate = typeof certificate;
