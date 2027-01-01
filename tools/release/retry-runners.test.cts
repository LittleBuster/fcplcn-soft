/**
 * @file retry-runners.test.cts
 * @brief Check runner detection and retry limits using recorded workflow shapes.
 */
'use strict';

const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const { test }: typeof import('node:test') = require('node:test');
import type { Job, Retry } from './retry-runners.cts';
const { retry }: { retry: Retry } = require('./retry-runners.cts');

const run = {
  id: 12,
  path: '.github/workflows/flasher.yml',
  workflow_id: 42,
  run_attempt: 1,
  head_branch: 'main',
  head_repository: { id: 123 },
  event: 'push',
  status: 'completed',
  conclusion: 'failure',
};
const blocked = {
  id: 5,
  conclusion: 'cancelled',
  runner_id: 0,
  runner_name: '',
  steps: [],
  check_run_url: 'https://api.github.com/repos/owner/repo/check-runs/55',
};
const failure = {
  annotation_level: 'failure',
  message: 'The job was not acquired by Runner of type hosted even after multiple attempts',
};

/** @brief Feed a synthetic failed workflow into the retry handler and capture its API calls. */
function simulate({
  event = run,
  latest = event,
  jobs = [blocked],
  annotations = [failure],
  count = jobs.length,
}: {
  event?: typeof run;
  latest?: typeof run;
  jobs?: Job[];
  count?: number;
  annotations?: (typeof failure)[];
} = {}) {
  const posts: string[] = [];
  const result = retry(event, (path, method) => {
    if (method === 'POST') return posts.push(path);
    if (path === 'actions/runs/12/jobs?filter=latest&per_page=100')
      return { jobs, total_count: count };
    if (path === 'check-runs/55/annotations') return annotations;
    if (path === 'actions/workflows/42/runs?branch=main&per_page=10')
      return { workflow_runs: [latest, event] };
    assert.fail('Unexpected request ' + path);
  });
  assert.equal(result, posts.length === 1);
  return posts;
}

test('all build workflows retry only the unassigned job up to the tenth attempt', () => {
  for (const name of ['home', 'flasher', 'firmware', 'container-images']) {
    const event = { ...run, path: `.github/workflows/${name}.yml`, run_attempt: 9 };
    const jobs = [{ conclusion: 'success' }, blocked, { conclusion: 'skipped' }];
    assert.deepEqual(simulate({ event, jobs }), ['actions/jobs/5/rerun']);
    assert.deepEqual(simulate({ event: { ...event, run_attempt: 10 }, jobs }), []);
  }
});

test('multiple capacity failures use one retry request and keep successful jobs', () => {
  const jobs = [blocked, { ...blocked, id: 6, conclusion: 'failure' }, { conclusion: 'success' }];
  assert.deepEqual(simulate({ jobs }), ['actions/runs/12/rerun-failed-jobs']);
});

test('never retry a manual cancellation, generic capacity notice, code failure or partial result', () => {
  for (const options of [
    { event: { ...run, conclusion: 'cancelled' } },
    { annotations: [] },
    { annotations: [{ ...failure, annotation_level: 'notice' }] },
    { annotations: [{ ...failure, message: 'The operation was canceled.' }] },
    { jobs: [{ ...blocked, runner_id: 2 }] },
    { jobs: [{ ...blocked, steps: [{ name: 'npm test' }] }] },
    { jobs: [blocked, { conclusion: 'failure', runner_name: 'Runner' }] },
    { jobs: [{ conclusion: 'skipped' }] },
    { count: 101 },
  ])
    assert.deepEqual(simulate(options), []);
});

test('ignore exhausted, unrelated, superseded or already retried runs', () => {
  for (const event of [
    { ...run, run_attempt: 11 },
    { ...run, path: '.github/workflows/retry-runners.yml' },
  ])
    assert.deepEqual(simulate({ event }), []);
  for (const latest of [
    { ...run, id: 13 },
    { ...run, id: 13, event: 'workflow_dispatch' },
    { ...run, run_attempt: 2 },
    { ...run, status: 'queued' },
  ])
    assert.deepEqual(simulate({ latest }), []);
});

test('PR and push runs on the same branch have separate refs', () => {
  const event = { ...run, event: 'pull_request' };
  assert.deepEqual(simulate({ event, latest: { ...run, id: 13 } }), ['actions/jobs/5/rerun']);
});
