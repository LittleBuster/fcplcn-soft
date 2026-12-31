/**
 * @file retry-runners.cts
 * @brief Requeue failed workflows only when an eligible hosted runner was never assigned.
 */
'use strict';

const fs: typeof import('node:fs') = require('node:fs');
const { execFileSync }: typeof import('node:child_process') = require('node:child_process');

export interface Job {
  id?: number;
  runner_id?: number;
  runner_name?: string;
  steps?: unknown[];
  conclusion: string;
  check_run_url?: string;
}
interface WorkflowRun {
  id: number;
  path: string;
  workflow_id: number;
  head_branch: string;
  head_repository?: { id: number };
  run_attempt: number;
  conclusion: string;
  event: string;
  status: string;
}
interface Annotation {
  annotation_level: string;
  message: string;
}
type Request = (path: string, method?: string) => unknown;
const workflows = new Set(['flasher', 'home', 'firmware', 'container-images']);
const maxAttempts = 10;

/** @brief Invoke the GitHub API using the CLI credentials provided by the workflow. */
function api(path: string, method = 'GET') {
  const result = execFileSync('gh', ['api', '--method', method, 'repos/{owner}/{repo}/' + path], {
    encoding: 'utf8',
  });
  return result ? JSON.parse(result) : null;
}

/** @brief Recognize runner allocation failures before any job step started. */
function unassigned(job: Job, request: Request) {
  if (
    !['cancelled', 'failure', 'timed_out'].includes(job.conclusion) ||
    job.runner_id ||
    job.runner_name ||
    job.steps?.length
  )
    return false;

  // A capacity notice alone may also be present on a manually cancelled job.
  const check = job.check_run_url?.match(/\/check-runs\/(\d+)$/);
  if (!check) return false;
  const annotations = request(`check-runs/${check[1]}/annotations`) as Annotation[];
  return annotations.some(
    ({ annotation_level, message }) =>
      annotation_level === 'failure' &&
      /the job was not acquired by runner of type hosted even after multiple attempts/i.test(
        message,
      ),
  );
}

/** @brief Requeue eligible failed jobs within the attempt limit after checking workflow identity. */
function retry(run: WorkflowRun, request: Request = api) {
  const workflow = run.path.match(/^\.github\/workflows\/([a-z-]+)\.yml$/);
  if (
    !workflow ||
    !workflows.has(workflow[1]) ||
    run.conclusion !== 'failure' ||
    !(run.run_attempt >= 1 && run.run_attempt < maxAttempts)
  )
    return false;

  const route = `actions/runs/${run.id}`;
  const { jobs, total_count } = request(`${route}/jobs?filter=latest&per_page=100`) as {
    jobs: Job[];
    total_count: number;
  };
  // Never retry a partial list or mix a capacity failure with a test/build failure.
  const blocked = jobs.filter((job) => !['success', 'skipped'].includes(job.conclusion));
  if (
    jobs.length !== total_count ||
    !blocked.length ||
    !blocked.every((job) => unassigned(job, request))
  )
    return false;

  // A new push or a manual retry may already have superseded the event.
  const query = new URLSearchParams({ branch: run.head_branch, per_page: '10' });
  const { workflow_runs } = request(`actions/workflows/${run.workflow_id}/runs?${query}`) as {
    workflow_runs: WorkflowRun[];
  };
  // PRs use a merge ref. A manual build of the branch can supersede a push on
  // that same ref, especially for images where concurrent builds cancel one another.
  const latest = workflow_runs.find(
    (item) =>
      item.head_repository?.id === run.head_repository?.id &&
      (item.event === 'pull_request') === (run.event === 'pull_request'),
  );
  if (
    latest?.id !== run.id ||
    latest.run_attempt !== run.run_attempt ||
    latest.status !== 'completed' ||
    latest.conclusion !== 'failure'
  )
    return false;

  console.log(
    `Attempt ${run.run_attempt + 1}/${maxAttempts} for run ${run.id}, jobs ${blocked.map((job) => job.id)}`,
  );
  request(
    blocked.length === 1 ? `actions/jobs/${blocked[0].id}/rerun` : `${route}/rerun-failed-jobs`,
    'POST',
  );
  return true;
}

if (require.main === module) {
  const { workflow_run } = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8'));
  if (!retry(workflow_run)) console.log('No hosted runner retry needed.');
}

export type Retry = typeof retry;
module.exports = { retry };
