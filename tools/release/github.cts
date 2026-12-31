/**
 * @file github.cts
 * @brief Shared version planning, draft handling and asset verification for GitHub releases.
 */
'use strict';

// Shared by Home, Flasher and firmware. No npm install or build tools needed.
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { execFileSync }: typeof import('node:child_process') = require('node:child_process');
const { hash }: typeof import('node:crypto') = require('node:crypto');
const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const {
  setTimeout: delay,
}: typeof import('node:timers/promises') = require('node:timers/promises');

interface Asset {
  name: string;
  size: number;
  sha: string;
  file: string;
}
interface Upload {
  name: string;
  size: number;
  state: string;
  digest: string;
}
interface Plan {
  version: string;
  previous?: string;
  existing?: boolean;
}
interface Release {
  id: number;
  draft: boolean;
  body: string | null;
}
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const run = (cmd: string, ...args: string[]) =>
  execFileSync(cmd, args, { encoding: 'utf8' }).trim();

/** @brief Parse the numeric components of a release version. */
function parts(version: string) {
  assert.match(version, stable);
  const numbers = version.split('.').map(Number);
  assert.ok(
    numbers.every((n) => n <= 65535),
    'Version component exceeds 65535',
  );
  return numbers;
}

/** @brief Compare versions numerically so patch 10 follows patch 9. */
function compare(a: string, b: string) {
  const x = parts(a),
    y = parts(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** @brief Hash the requested release files and build the upload inventory. */
function manifest(directory: string, names: string[]) {
  assert.deepEqual(
    fs.readdirSync(directory).sort(),
    [...names].sort(),
    'Unexpected release assets',
  );
  const files: Asset[] = [];
  /** @brief Include a single local file and its checksum in the upload manifest. */
  function add(name: string) {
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

/** @brief Match the remote asset list against the expected local release manifest. */
function verifyUpload(files: Asset[], assets: Upload[]) {
  assert.equal(assets.length, files.length);
  for (const { name, size, sha } of files) {
    const asset = assets.find((entry) => entry.name === name);
    assert.ok(asset && asset.state === 'uploaded', 'Missing asset: ' + name);
    assert.equal(asset.size, size, 'Unexpected size: ' + name);
    assert.equal(asset.digest, 'sha256:' + sha, 'Unexpected digest: ' + name);
  }
}

/** @brief Bind release planning and publication to one product's version prefix. */
function releaseChannel(channel: string, base: string, product: string) {
  assert.match(channel, /^[a-z]+$/);
  const tag = (version: string) => channel + '-v' + version;

  // Reserve a number as soon as the tag exists. Retrying a failed draft upload
  // for the same commit must never advance the version or move a tag.
  /** @brief Choose the next version or reuse the tag already assigned to this commit. */
  function plan(base: string, sha: string, refs: string): Plan {
    parts(base);
    assert.match(sha, /^[a-f0-9]{40}$/);
    const commits = new Map<string, string>();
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

  /** @brief Compute the release plan from the remote tag list. */
  function remotePlan() {
    const sha = process.env.GITHUB_SHA;
    assert.ok(sha, 'Missing GITHUB_SHA');
    assert.equal(sha, run('git', 'rev-parse', 'HEAD'));
    return plan(base, sha, run('git', 'ls-remote', '--tags', 'origin', 'refs/tags/' + tag('*')));
  }

  /** @brief Resolve the GitHub release for a version within this channel. */
  function findRelease(version: string): Release | null {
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
  /** @brief Wait for the release draft to become visible using a bounded polling interval. */
  async function waitForDraft(
    version: string,
    lookup = findRelease,
    wait: (ms: number) => Promise<unknown> = delay,
  ) {
    for (const ms of [0, 1000, 2000, 4000, 8000, 16000, 30000]) {
      if (ms) await wait(ms);
      const release = lookup(version);
      if (release) return release;
    }
    throw new Error(`GitHub did not list ${tag(version)} after creation. Retry publication.`);
  }

  /** @brief Publish release planning outputs for downstream workflow jobs. */
  function prepare(
    packageChanged: (previous: string) => boolean,
    onMain = process.env.GITHUB_REF === 'refs/heads/main',
  ) {
    const next: Plan = onMain ? remotePlan() : { version: base };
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
      process.env.GITHUB_OUTPUT!,
      `version=${next.version}\nskip=${Boolean(skip)}\n`,
    );
  }

  /** @brief Validate the complete asset set before publishing the versioned release. */
  async function publish(
    version: string,
    directory: string,
    names: string[],
    title: string,
    notes: string,
  ) {
    assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
    const ref = tag(version);
    const sha = process.env.GITHUB_SHA;
    assert.ok(sha, 'Missing GITHUB_SHA');
    const next = remotePlan();
    assert.equal(version, next.version, 'Release tags changed during packaging');
    let release = findRelease(version);
    const sameDraft = (body: string | null) => body?.replaceAll('\r\n', '\n').trimEnd() === notes;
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

const github = { releaseChannel, manifest, parts, compare, verifyUpload, run };
export type GitHub = typeof github;
module.exports = github;
