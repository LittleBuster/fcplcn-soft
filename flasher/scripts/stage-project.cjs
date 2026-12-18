'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const repository = path.resolve(__dirname, '../..');
const destination = path.resolve(__dirname, '../.build/project');
const sources = [
  'config/product.json',
  'config/firmware-profiles.json',
  'firmware/CMakeLists.txt',
  'firmware/partitions.csv',
  'firmware/sdkconfig.defaults',
  'firmware/dependencies.lock',
  'firmware/cmake',
  'firmware/main',
  'firmware/web',
  'firmware/setup_web',
  'firmware/tools',
  'tools/firmware/build-base',
  'tools/firmware/idf',
  'tools/esp/requirements.lock.txt',
  'tools/esp/esptool',
  'tools/esp/ports',
  'install.sh',
  'deploy/entrypoint.sh',
  'deploy/platform.sh',
  'deploy/platform',
  'deploy/python/firmware.py',
  'deploy/python/lib',
];
const excluded = new Set(['.DS_Store', '__pycache__', '.test-output', '.venv', 'node_modules']);
const hash = createHash('sha256');

function copy(relative) {
  const source = path.join(repository, relative);
  const stat = fs.lstatSync(source);
  const target = path.join(staging, relative);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(source).sort()) {
      if (!excluded.has(entry) && !entry.endsWith('.pyc')) copy(path.join(relative, entry));
    }
  } else if (stat.isFile()) {
    const data = fs.readFileSync(source);
    hash.update(relative.split(path.sep).join('/')).update('\0').update(data).update('\0');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data, { mode: stat.mode & 0o777 });
  } else {
    throw new Error(`Unsupported source entry: ${relative}`);
  }
}

fs.mkdirSync(path.dirname(destination), { recursive: true });
const staging = fs.mkdtempSync(path.join(path.dirname(destination), 'project-'));
try {
  for (const relative of sources) copy(relative);
  const id = hash.digest('hex');
  fs.writeFileSync(path.join(staging, 'source-id.txt'), id + '\n');
  fs.rmSync(destination, { recursive: true, force: true });
  fs.renameSync(staging, destination);
  console.log(`FCPLCn firmware source: ${id.slice(0, 12)}`);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
