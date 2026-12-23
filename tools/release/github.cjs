'use strict';

// Shared by Home, Flasher and firmware. No npm install or build tools needed.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { hash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();

function parts(version) {
  assert.match(version, stable);
  const numbers = version.split('.').map(Number);
  assert.ok(
    numbers.every((n) => n <= 65535),
    'Version component exceeds 65535',
  );
  return numbers;
}

function compare(a, b) {
  const x = parts(a),
    y = parts(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

function manifest(directory, names) {
  assert.deepEqual(
    fs.readdirSync(directory).sort(),
    [...names].sort(),
    'Unexpected release assets',
  );
  const files = [];
  function add(name) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    assert.ok(stat.isFile() && stat.size > 0, 'Invalid release asset: ' + name);
    files.push({ name, file, size: stat.size, sha: hash('sha256', fs.readFileSync(file)) });
  }
  names.forEach(add);
  fs.writeFileSync(
    path.join(directory, 'SHA256SUMS'),
    files.map(({ name, sha }) => `${sha}  ${name}\n`).join(''),
    { flag: 'wx' },
  );
  add('SHA256SUMS');
  return files;
}

function verifyUpload(files, assets) {
  assert.equal(assets.length, files.length);
  for (const { name, size, sha } of files) {
    const asset = assets.find((entry) => entry.name === name);
    assert.ok(asset && asset.state === 'uploaded', 'Missing asset: ' + name);
    assert.equal(asset.size, size, 'Unexpected size: ' + name);
    assert.equal(asset.digest, 'sha256:' + sha, 'Unexpected digest: ' + name);
  }
}

function releaseChannel(channel, base, product) {
  assert.match(channel, /^[a-z]+$/);
  const tag = (version) => channel + '-v' + version;

  // Reserve a number as soon as the tag exists. Retrying a failed draft upload
  // for the same commit must never advance the version or move a tag.
  function plan(base, sha, refs) {
    parts(base);
    assert.match(sha, /^[a-f0-9]{40}$/);
    const commits = new Map();
    for (const line of refs.trim().split('\n')) {
      const match = /^([a-f0-9]{40})\s+refs\/tags\/([a-z]+)-v([\d.]+)(\^\{\})?$/.exec(line);
      if (!match || match[2] !== channel || !stable.test(match[3])) continue;
      const [, id, , version, peeled] = match;
      if (peeled || !commits.has(version)) commits.set(version, id);
    }
    const versions = [...commits.keys()].sort(compare);
    const same = versions.findLast((version) => commits.get(version) === sha);
    if (same) return { version: same, existing: true };
    const last = versions.at(-1);
    if (!last || compare(last, base) < 0) return { version: base, previous: last };
    const [major, minor, patch] = parts(last);
    const version = [major, minor, patch + 1].join('.');
    parts(version);
    return { version, previous: last };
  }

  function remotePlan() {
    const sha = process.env.GITHUB_SHA;
    assert.equal(sha, run('git', 'rev-parse', 'HEAD'));
    return plan(base, sha, run('git', 'ls-remote', '--tags', 'origin', 'refs/tags/' + tag('*')));
  }

  function findRelease(version) {
    const raw = run(
      'gh',
      'api',
      '--paginate',
      'repos/{owner}/{repo}/releases?per_page=100',
      '--jq',
      `.[] | select(.tag_name == "${tag(version)}") | {id, draft, body}`,
    );
    return raw ? JSON.parse(raw) : null;
  }

  // GitHub can acknowledge creation before its list endpoint returns the new
  // draft. Retry the read only. Never create a second release or move a tag.
  async function waitForDraft(version, lookup = findRelease, wait = delay) {
    for (const ms of [0, 1000, 2000, 4000, 8000, 16000, 30000]) {
      if (ms) await wait(ms);
      const release = lookup(version);
      if (release) return release;
    }
    throw new Error(`GitHub did not list ${tag(version)} after creation. Retry publication.`);
  }

  function prepare(packageChanged, onMain = process.env.GITHUB_REF === 'refs/heads/main') {
    const next = onMain ? remotePlan() : { version: base };
    let skip = next.existing && findRelease(next.version)?.draft === false;
    // Do not publish a stale rerun as an upgrade over a newer release.
    if (next.previous) {
      const status = run(
        'gh',
        'api',
        `repos/{owner}/{repo}/compare/${tag(next.previous)}...${process.env.GITHUB_SHA}?per_page=1`,
        '--jq',
        '.status',
      );
      assert.equal(status, 'ahead', 'New release must descend from the previous release');
      if (process.env.GITHUB_EVENT_NAME === 'push' && !packageChanged(next.previous)) {
        skip = findRelease(next.previous)?.draft === false;
      }
    }
    console.log(product, skip ? 'package already published' : `build ${next.version}`);
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `version=${next.version}\nskip=${Boolean(skip)}\n`,
    );
  }

  async function publish(version, directory, names, title, notes) {
    assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
    const ref = tag(version);
    const sha = process.env.GITHUB_SHA;
    const next = remotePlan();
    assert.equal(version, next.version, 'Release tags changed during packaging');
    let release = findRelease(version);
    const sameDraft = (body) => body?.replaceAll('\r\n', '\n').trimEnd() === notes;
    if (release) {
      assert.ok(next.existing, 'Release has no matching tag');
      if (!release.draft) return;
      assert.ok(sameDraft(release.body), 'Refusing to overwrite an unrelated draft');
    }
    const files = manifest(directory, names);
    if (!next.existing) run('git', 'push', 'origin', `${sha}:refs/tags/${ref}`);
    const checkTag = () => {
      const current = remotePlan();
      assert.ok(current.existing && current.version === version, 'Release tag moved');
    };
    checkTag();
    if (!release) {
      run(
        'gh',
        'release',
        'create',
        ref,
        '--verify-tag',
        '--target',
        sha,
        '--draft',
        '--latest=false',
        '--title',
        title,
        '--notes',
        notes,
      );
      release = await waitForDraft(version);
      assert.ok(release?.draft && sameDraft(release.body), 'Missing release draft');
    }
    run('gh', 'release', 'upload', ref, '--clobber', ...files.map(({ file }) => file));
    const assets = run(
      'gh',
      'api',
      `repos/{owner}/{repo}/releases/${release.id}/assets?per_page=100`,
    );
    verifyUpload(files, JSON.parse(assets));
    checkTag();
    console.log(
      run('gh', 'release', 'edit', ref, '--draft=false', '--latest=false', '--verify-tag'),
    );
  }

  return { tag, plan, remotePlan, prepare, publish, waitForDraft };
}

module.exports = { releaseChannel, manifest, parts, compare, verifyUpload, run };
