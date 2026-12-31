/**
 * @file stack.mts
 * @brief Isolated local cloud and hub stack with disposable services and simulated PLCs.
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer as createTLS, setDefaultCACertificates } from 'node:tls';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import type { ChildProcess } from 'node:child_process';
import type { AddressInfo, Server, Socket } from 'node:net';
import type { Certificate } from './tls.cts';
const { certificate }: { certificate: Certificate } = createRequire(import.meta.url)('./tls.cts');
type Credentials = ReturnType<Certificate>;
type Variables = Record<string, string>;
/** @brief Read a mandatory simulator environment setting or fail before creating services. */
function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error('Запустите стенд через simulate.sh');
  return value;
}

const directory = required('FCPLCN_SIM_DIR');
const ready = required('FCPLCN_SIM_READY');

process.umask(0o077);
const host = '127.0.0.1';
const postgres = 'postgres:18.7-alpine';
const mosquitto = 'eclipse-mosquitto:2.0.23';
const secret = () => randomBytes(24).toString('hex');
const children: ChildProcess[] = [];
const containers = new Set<string>();
const sockets = new Set<Socket>();
const stop = new AbortController();
const { signal } = stop;
process.on('SIGINT', () => stop.abort());
process.on('SIGTERM', () => stop.abort());

const execute = promisify(execFile);
/** @brief Run a Docker command for the private simulation stack. */
async function docker(args: string[], env: Variables = {}) {
  try {
    const { stdout } = await execute('docker', args, {
      env: { ...process.env, ...env },
      timeout: args[0] === 'pull' ? 180000 : 10000,
      // Capture the container ID even if the user stopped the menu during creation.
      signal: ['create', 'rm'].includes(args[0]) ? undefined : signal,
    });
    return stdout.trim();
  } catch (error) {
    // Keep service credentials and the provisioning command out of the menu logs.
    throw new Error(
      'Docker (' +
        args[0] +
        ') — ' +
        ((error as { stderr?: string }).stderr?.trim() || (error as NodeJS.ErrnoException).code),
    );
  }
}

// Do any slow downloads before allocating containers, so Ctrl+C can cancel them.
/** @brief Make sure the required container image is available before starting its service. */
async function ensureImage(image: string) {
  try {
    await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
  } catch {
    signal.throwIfAborted();
    console.log('Загрузка ' + image);
    await docker(['pull', image]);
  }
}

/** @brief Start a disposable service with isolated ports, variables and configuration files. */
async function startContainer(
  image: string,
  port: number,
  env: Variables = {},
  files: Variables = {},
) {
  signal.throwIfAborted();
  const id = await docker(
    [
      'create',
      '--pull=never',
      '--rm',
      '--publish',
      host + '::' + port,
      ...Object.keys(env).flatMap((key) => ['--env', key]),
      image,
    ],
    env,
  );
  containers.add(id);
  for (const [source, target] of Object.entries(files)) {
    signal.throwIfAborted();
    await docker(['cp', source, id + ':' + target]);
  }
  signal.throwIfAborted();
  await docker(['start', id]);
  const address = await docker(['port', id, port + '/tcp']);
  if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error('Нет локального порта ' + image);
  return { id, address };
}

/** @brief Start the simulator broker with its own certificates and account data. */
async function startBroker(password: string, credentials: Credentials) {
  // Seed the plugin exactly once. Its initial admin already has control and subscribe
  // permissions. Only the cloud service may send a request to a paired simulated hub.
  const security = JSON.parse(
    await docker(
      [
        'run',
        '--pull=never',
        '--rm',
        '--env',
        'PASSWORD',
        '--entrypoint',
        'sh',
        mosquitto,
        '-ec',
        'mosquitto_ctrl dynsec init /tmp/account.json cloud "$PASSWORD" >/dev/null; cat /tmp/account.json',
      ],
      { PASSWORD: password },
    ),
  );
  security.roles[0].acls.push({
    acltype: 'publishClientSend',
    topic: 'fcplcn-cloud/v1/hubs/+/request',
    allow: true,
  });
  const seed = join(directory, 'broker');
  await mkdir(join(seed, 'tls'), { recursive: true });
  await writeFile(join(seed, 'tls/server.crt'), credentials.cert);
  await writeFile(join(seed, 'tls/server.key'), credentials.key);
  await writeFile(join(seed, 'dynamic-security.json'), JSON.stringify(security));
  const { address } = await startContainer(
    mosquitto,
    8883,
    {},
    {
      [seed + '/.']: '/mosquitto/data/',
      'cloud/deploy/mosquitto.conf': '/mosquitto/config/mosquitto.conf',
    },
  );
  return 'mqtts://' + address;
}

/** @brief Bind the local server and wait until it can accept connections. */
async function listen(server: Server) {
  server.listen(0, host);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

/** @brief Ask the operating system for an available loopback port. */
async function freePort() {
  const server = createServer();
  const port = await listen(server);
  server.close();
  return port;
}

/** @brief Start the child process used by the current simulation or benchmark. */
function launch(entry: string, env: Variables) {
  signal.throwIfAborted();
  const child = spawn(process.execPath, [entry], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { PATH: process.env.PATH, HOME: directory, ...env },
  });
  children.push(child);
  child.once('error', (error) => stop.abort(error));
  child.once('exit', () => stop.abort(new Error('Завершился сервер ' + entry)));
}

/** @brief Wait for a test condition within a bounded interval. */
async function until(description: string, action: () => Promise<boolean | string>) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    signal.throwIfAborted();
    if (await action().catch(() => false)) return;
    await sleep(250, undefined, { signal });
  }
  throw new Error('Не удалось дождаться запуска ' + description);
}

// Keep the real HTTP entrypoint and terminate TLS locally as in front of the deployed cloud.
/** @brief Terminate TLS for the isolated simulator and forward traffic to the local service. */
function proxy(credentials: Credentials, port: number) {
  const server = createTLS(credentials, (socket) => {
    const upstream = connect(port, host);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return server;
}

/** @brief Create a client for the selected simulator origin. */
function client(origin: string) {
  const headers: Record<string, string> = { Origin: origin, 'Content-Type': 'application/json' };
  return async (path: string, body?: object) => {
    const response = await fetch(origin + '/api/v1' + path, {
      method: body ? 'POST' : 'GET',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(path + ' — ' + (data.error || response.status));
    const cookie = response.headers.get('set-cookie');
    if (cookie) headers.Cookie = cookie.split(';')[0];
    if (data.csrfToken) headers['X-FCPLCN-CSRF'] = data.csrfToken;
    return data;
  };
}

let tls: ReturnType<typeof proxy> | undefined;
/** @brief Start the isolated simulation and release managed services on shutdown. */
async function main() {
  const endpoint =
    process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT
      ? process.env.DOCKER_HOST
      : await docker(['context', 'inspect', '-f', '{{.Endpoints.docker.Host}}']);
  if (!endpoint.startsWith('unix://')) throw new Error('Нужен локальный Docker');
  await docker(['info', '--format', '{{.ServerVersion}}']);
  await ensureImage(postgres);
  await ensureImage(mosquitto);
  const credentials = certificate(directory);
  setDefaultCACertificates([credentials.cert]);
  const dbPassword = secret(),
    mqttPassword = secret(),
    setupKey = secret();
  console.log('Подготовка временной базы PostgreSQL и брокера MQTT');
  const database = await startContainer(postgres, 5432, { POSTGRES_PASSWORD: dbPassword });
  const broker = await startBroker(mqttPassword, credentials);
  await until('PostgreSQL', () =>
    docker(['exec', database.id, 'pg_isready', '-h', host, '-U', 'postgres']),
  );
  const port = await freePort();
  tls = proxy(credentials, port);
  const origin = 'https://' + host + ':' + (await listen(tls));
  launch('cloud/dist/cloud/server/main.js', {
    FCPLCN_CLOUD_PORT: String(port),
    FCPLCN_CLOUD_PUBLIC_ORIGIN: origin,
    FCPLCN_CLOUD_SETUP_KEY: setupKey,
    FCPLCN_CLOUD_DATABASE_URL:
      'postgresql://postgres:' + dbPassword + '@' + database.address + '/postgres',
    FCPLCN_CLOUD_DATA_DIR: join(directory, 'cloud'),
    FCPLCN_CLOUD_MQTT_URL: broker,
    FCPLCN_CLOUD_PUBLIC_MQTT_URL: broker,
    FCPLCN_CLOUD_MQTT_CA: credentials.cert,
    FCPLCN_CLOUD_PUBLIC_MQTT_CA: credentials.cert,
    FCPLCN_CLOUD_MQTT_USERNAME: 'cloud',
    FCPLCN_CLOUD_MQTT_PASSWORD: mqttPassword,
  });
  const hubPort = await freePort();
  const hub = 'http://' + host + ':' + hubPort;
  launch('hub/dist/server/main.js', {
    FCPLCN_HUB_MODE: 'demo',
    FCPLCN_HUB_PORT: String(hubPort),
    FCPLCN_HUB_ANNOUNCE: '0',
    FCPLCN_HUB_DATA_DIR: join(directory, 'hub'),
    NODE_EXTRA_CA_CERTS: join(directory, 'cert.pem'),
  });
  await until('облака', async () => (await fetch(origin + '/ready', { signal })).ok);
  await until('хаба', async () => (await fetch(hub + '/health', { signal })).ok);

  const owner = client(origin),
    local = client(hub);
  const user = 'admin',
    password = secret();
  await owner('/auth/setup', {
    username: user,
    password,
    setupKey,
    email: 'admin@example.test',
    name: 'Администратор',
  });
  const home = await owner('/homes', { name: 'Демонстрационный дом' });
  const { code } = await owner('/homes/' + home.id + '/pairing', {});
  await local('/auth/login', { username: 'admin', password: '' });
  await local('/cloud/pair', { url: origin, code, name: 'Хаб' });
  const path = '/homes/' + home.id;
  await until(
    'виртуальных ПЛК',
    async () =>
      (await owner(path)).hubs.some((item: { online: boolean }) => item.online) &&
      (await owner(path + '/hub/overview')).devices.length > 0,
  );
  await writeFile(
    ready + '.tmp',
    JSON.stringify({ origin, user, password, cert: credentials.cert, hub }),
  );
  await rename(ready + '.tmp', ready);
  console.log('Демонстрационный дом подключён, хаб ' + hub);
  if (!signal.aborted) await once(signal, 'abort');
  signal.throwIfAborted();
}

try {
  await main();
} catch (error) {
  if (!signal.aborted || signal.reason?.name !== 'AbortError') {
    console.error((signal.aborted ? signal.reason : error).message);
    process.exitCode = 1;
  }
} finally {
  stop.abort();
  tls?.close();
  for (const socket of sockets) socket.destroy();
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      const deadline = setTimeout(() => child.kill('SIGKILL'), 5000);
      await once(child, 'exit');
      clearTimeout(deadline);
    }),
  );
  if (containers.size)
    await docker(['rm', '-fv', ...containers]).catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  await rm(ready, { force: true });
}
