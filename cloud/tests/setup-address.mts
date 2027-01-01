/**
 * @file setup-address.mts
 * @brief Verify cloud address changes against temporary Docker volumes and certificates.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('address migration only changes the broker leaf, address metadata and Compose environment', (t) => {
  const project = 'addr-' + randomUUID().replaceAll('-', '');
  const runtime = mkdtempSync(join(tmpdir(), 'fcplcn-addr-'));
  const envFile = join(runtime, '.env');
  const setupScript = fileURLToPath(new URL('../deploy/setup.sh', import.meta.url));
  const image = project + '-setup:local';
  const volumes = ['private', 'broker', 'cloud'].map((name) => project + '_' + name);
  const options = { encoding: 'utf8', stdio: 'pipe' } as const;
  const docker = (...args: string[]) => execFileSync('docker', args, options);
  const setup = (...args: string[]) =>
    execFileSync('sh', [setupScript, ...args], {
      ...options,
      env: {
        ...process.env,
        FCPLCN_PROJECT: project,
        FCPLCN_DOMAIN: '',
        FCPLCN_RUNTIME_DIR: runtime,
        FCPLCN_DOCKER_SUDO: '0',
      },
    });
  const inspect = (script: string) =>
    docker(
      'run',
      '--rm',
      '--network',
      'none',
      '--entrypoint',
      'sh',
      '-v',
      volumes[0] + ':/state/private',
      '-v',
      volumes[1] + ':/state/broker',
      image,
      '-ec',
      'cd /state && ' + script,
    );
  t.after(() => {
    rmSync(runtime, { recursive: true, force: true });
    docker('volume', 'rm', '--force', ...volumes);
    docker('image', 'rm', image);
  });
  let current = 'initial.example.com';
  assert.throws(
    () => setup('other.example.com', '--previous-address', current),
    /requires an existing Compose environment/,
  );
  setup(current);
  const stable = () =>
    inspect(
      'find private broker -type f ! -name deployment.json ! -name server.key ! -name server.crt -exec sha256sum {} + | sort',
    );
  const before = stable();
  assert.match(before, /private\/cloud\/master-key/);
  assert.match(before, /broker\/dynamic-security\.json/);
  const metadata = JSON.parse(inspect('cat private/deployment.json'));
  const issuer = new X509Certificate(inspect('cat private/issuer/ca.crt'));
  const leaf = () => new X509Certificate(inspect('cat broker/tls/server.crt'));
  let original = leaf();
  const environment = readFileSync(envFile, 'utf8');
  assert.throws(() => setup('other.example.com'), /another domain or project/);
  assert.throws(
    () => setup('other.example.com', '--previous-address', 'wrong.example.com'),
    /another domain or project/,
  );
  inspect(`sed -i 's/${project}/another-project/' private/deployment.json`);
  assert.throws(
    () => setup('other.example.com', '--previous-address', current),
    /another domain or project/,
  );
  inspect(`sed -i 's/another-project/${project}/' private/deployment.json`);
  writeFileSync(envFile, environment + 'UNEXPECTED=true\n');
  assert.throws(
    () => setup('other.example.com', '--previous-address', current),
    /environment does not match/,
  );
  writeFileSync(envFile, environment);
  assert.equal(leaf().fingerprint256, original.fingerprint256);
  for (const address of [
    'other.example.com',
    '8.8.8.8',
    '2606:4700:4700::1111',
    'last.example.com',
  ]) {
    const host = isIP(address) === 6 ? '[' + address + ']' : address;
    setup(host, '--previous-address', current);
    const updated = leaf();
    assert.notEqual(updated.fingerprint256, original.fingerprint256);
    assert.ok(updated.verify(issuer.publicKey));
    assert.ok(isIP(address) ? updated.checkIP(address) : updated.checkHost(address));
    assert.ok(!(isIP(current) ? updated.checkIP(current) : updated.checkHost(current)));
    assert.ok(updated.checkHost('broker'));
    assert.ok(updated.checkIP('127.0.0.1'));
    assert.deepEqual(JSON.parse(inspect('cat private/deployment.json')), {
      ...metadata,
      domain: address,
    });
    assert.equal(stable(), before);
    const extra = isIP(address)
      ? `FCPLCN_PUBLIC_HOST=${host}\nFCPLCN_CADDY_TLS_POLICY=ip_tls\n`
      : '';
    assert.equal(
      readFileSync(envFile, 'utf8'),
      `FCPLCN_PROJECT=${project}\nFCPLCN_DOMAIN=${address}\n${extra}`,
    );
    original = updated;
    current = address;
  }
  setup(current);
  assert.equal(leaf().fingerprint256, original.fingerprint256);
  inspect('mv private/issuer/ca.key private/issuer/ca.key.saved');
  assert.throws(
    () => setup('other.example.com', '--previous-address', current),
    /complete existing deployment/,
  );
  inspect('test ! -e private/issuer/ca.key');
  assert.equal(leaf().fingerprint256, original.fingerprint256);
});
