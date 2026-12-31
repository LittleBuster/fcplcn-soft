/**
 * @file stage-project.cts
 * @brief Stage the firmware project with compiled web assets and a content-based source ID.
 */
'use strict';
export type {};

const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const { createHash }: typeof import('node:crypto') = require('node:crypto');

const repository = path.resolve(__dirname, '../..');
const destination = path.resolve(__dirname, '../.build/project');
const sources: string[] = require('./project-sources.cts');
const {
  buildWeb,
  buildSetup,
}: typeof import('../../firmware/web/build.mts') = require('../../firmware/web/build.mts');
const excluded = new Set(['.DS_Store', '__pycache__', '.test-output', '.venv', 'node_modules']);
const hash = createHash('sha256');

/** @brief Copy ordinary source files in deterministic order while excluding local caches. */
function copy(relative: string) {
  const source = path.join(repository, relative);
  const stat = fs.lstatSync(source);
  const target = path.join(staging, relative);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(source).sort()) {
      if (!excluded.has(entry) && !entry.endsWith('.pyc')) copy(path.join(relative, entry));
    }
  } else if (stat.isFile()) {
    const data = fs.readFileSync(source);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data, { mode: stat.mode & 0o777 });
  } else {
    throw new Error(`Unsupported source entry: ${relative}`);
  }
}

fs.mkdirSync(path.dirname(destination), { recursive: true });
const staging = fs.mkdtempSync(path.join(path.dirname(destination), 'project-'));
try {
  // The target machine only needs the IDF toolchain. Package executable browser
  // scripts and hash the resulting bytes, including the board artwork.
  for (const relative of sources) {
    const source = path.join(repository, relative);
    const target = path.join(staging, relative);
    if (relative === 'firmware/web') {
      buildWeb(source, target);
      copy('firmware/web/board-art');
    } else if (relative === 'firmware/setup_web') {
      buildSetup(source, target);
    } else copy(relative);
  }
  const files = fs
    .readdirSync(staging, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(staging, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'),
    )
    .sort();
  for (const file of files) {
    hash
      .update(file)
      .update('\0')
      .update(fs.readFileSync(path.join(staging, file)))
      .update('\0');
  }
  const id = hash.digest('hex');
  fs.writeFileSync(path.join(staging, 'source-id.txt'), id + '\n');
  fs.rmSync(destination, { recursive: true, force: true });
  fs.renameSync(staging, destination);
  console.log(`FCPLCn firmware source: ${id.slice(0, 12)}`);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
