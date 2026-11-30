import { z } from 'zod/v4';
import type { PrStatus, PrStatusFetchOptions } from '../../core/workflow/system/pr-execution-context.js';
import { PrCiFailureSchema, PrCiRerunSchema,
  type PrCiFailure, type PrCiRerun, type PrCiRerunResult } from '../../core/workflow/system/pr-ci.js';
import { runPrCommand } from './pr-command.js';
import { assertGitHubPullRequestTarget, type GitHubPullRequestTarget } from './pull-request-target.js';

const FAILED_LOG_MAX_BUFFER = 64 * 1024 * 1024;
const MAX_FAILED_LOG_CHARS = 200_000;

const RunSchema = z.object({
  databaseId: z.number().int().positive(),
  url: z.string().url(),
  headSha: z.string().regex(/^[0-9a-f]{40}$/i),
  attempt: z.number().int().positive(),
  status: z.string(),
  conclusion: z.string().nullable(),
  jobs: z.array(z.object({
    databaseId: z.number().int().positive(), name: z.string(), url: z.string().url(),
    status: z.string(), conclusion: z.string().nullable(),
  })),
});
type CiRun = z.infer<typeof RunSchema>;
type CiRunJob = CiRun['jobs'][number];

// #292: a completed failure attempt is only usable evidence when every listed job finished with a known
// conclusion. A job whose conclusion this adapter does not recognise, or that has not finished, is a hole in
// the attempt list even when another job of the same run carries a log.
const KNOWN_JOB_CONCLUSIONS = new Set(['success', 'failure', 'cancelled', 'timed_out', 'action_required',
  'neutral', 'skipped', 'stale']);

function incompleteJobs(run: CiRun): CiRunJob[] {
  return run.jobs.filter((job) => job.status !== 'completed' || !KNOWN_JOB_CONCLUSIONS.has(job.conclusion ?? ''));
}

function isFailedJob(job: CiRunJob): boolean {
  return !['success', 'neutral', 'skipped'].includes(job.conclusion ?? '');
}

const PrHeadSchema = z.object({
  number: z.number().int().positive(),
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/i),
});

export function actionsReference(value: string) {
  const url = new URL(value);
  const match = /^\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)(?:\/attempts\/\d+)?(?:\/(jobs?)\/(\d+))?\/?$/.exec(url.pathname);
  if (url.protocol !== 'https:' || !match) throw new Error('Unsupported Actions check URL');
  return { id: Number(match[3]), repository: `${url.hostname}/${match[1]}/${match[2]}`,
    hostname: url.hostname, owner: match[1]!, repo: match[2]!,
    // Only `/job/<id>` carries the job's database ID; the number in `/jobs/<number>` is a different identifier.
    jobId: match[4] === 'job' ? Number(match[5]) : undefined };
}

async function readRun(id: number, cwd: string, options?: PrStatusFetchOptions, url?: string, target?: GitHubPullRequestTarget): Promise<CiRun> {
  const run = RunSchema.parse(JSON.parse(await runPrCommand([
    'run', 'view', String(id), '--json', 'databaseId,url,headSha,attempt,status,conclusion,jobs',
    ...(target === undefined ? [] : ['--repo', `${target.hostname}/${target.owner}/${target.repo}`]),
  ], cwd, options)));
  if (run.databaseId !== id || actionsReference(run.url).id !== id) throw new Error('Actions run ID does not match the requested run');
  if (url !== undefined && actionsReference(run.url).repository !== actionsReference(url).repository) {
    throw new Error('Actions run repository does not match the failed check');
  }
  return run;
}

/** `undefined`: the check has no Actions log. `'unreadable'`: it points at Actions, but not in a form we can read. */
function actionsCheckReference(check: { kind: string; url: string | null }) {
  if (check.kind !== 'CheckRun' || check.url === null) return undefined;
  try { return { ...actionsReference(check.url), url: check.url }; }
  catch {
    try { return new URL(check.url).pathname.includes('/actions/runs/') ? 'unreadable' as const : undefined; }
    catch { return undefined; }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function collectPrCiFailure(
  status: PrStatus, headSha: string, cwd: string, options?: PrStatusFetchOptions,
  target?: GitHubPullRequestTarget,
): Promise<PrCiFailure> {
  const result: PrCiFailure = { number: status.number, headSha, complete: false, checks: [], unavailable: [] };
  if (status.headSha !== headSha || !status.ci.finished || status.ci.passed) {
    result.unavailable.push({ name: 'CI', reason: 'PR HEAD or completed failure does not match the investigation target' });
    return result;
  }
  const runs = new Map<string, Promise<CiRun>>();
  const logs = new Map<string, Promise<string | null>>();
  const external: NonNullable<PrCiFailure['external']> = [];
  const seenJobsByRun = new Map<string, Set<number>>();
  const runsByKey = new Map<string, { run: CiRun; reference: ReturnType<typeof actionsReference> & { url: string } }>();

  async function processJobs(
    checkName: string,
    run: CiRun,
    key: string,
    reference: { repository: string },
    jobs: CiRunJob[],
  ): Promise<PrCiFailure['checks'][number]['jobs']> {
    const processed: PrCiFailure['checks'][number]['jobs'] = [];
    for (const job of jobs) {
      const jobReference = actionsReference(job.url);
      if (jobReference.id !== run.databaseId || jobReference.repository !== reference.repository) {
        throw new Error('Failed job reference does not match the Actions run');
      }
      const details = { id: job.databaseId, name: job.name, url: job.url };
      try {
        const logKey = `${key}/${run.attempt}/${job.databaseId}`;
        let pendingLog = logs.get(logKey);
        if (!pendingLog) {
          pendingLog = runPrCommand([
            'run', 'view', String(run.databaseId),
            '--attempt', String(run.attempt), '--job', String(job.databaseId), '--log-failed',
            ...(target === undefined ? [] : ['--repo', `${target.hostname}/${target.owner}/${target.repo}`]),
          ], cwd, options, FAILED_LOG_MAX_BUFFER).then((text) => {
            if (text.trim().length === 0) return null;
            return text.length > MAX_FAILED_LOG_CHARS
              ? `[truncated: last ${MAX_FAILED_LOG_CHARS} characters]\n${text.slice(-MAX_FAILED_LOG_CHARS)}`
              : text;
          });
          logs.set(logKey, pendingLog);
        }
        const log = await pendingLog;
        if (log === null) throw new Error(`Failed job ${job.databaseId} has no log content`);
        processed.push({ ...details, log });
      } catch (error) {
        options?.signal?.throwIfAborted();
        processed.push(details);
        result.unavailable.push({ name: checkName, url: job.url, reason: errorText(error) });
      }
    }
    return processed;
  }

  for (const check of status.ci.checks ?? []) {
    if (!check.finished || check.passed) continue;
    const reference = actionsCheckReference(check);
    if (reference === undefined) {
      external.push({ name: check.name, url: check.url });
      continue;
    }
    if (reference === 'unreadable') {
      result.unavailable.push({ name: check.name, url: check.url, reason: 'Unsupported Actions check URL' });
      continue;
    }
    try {
      const key = `${reference.repository}/${reference.id}`;
      let pending = runs.get(key);
      if (!pending) {
        pending = readRun(reference.id, cwd, options, reference.url, target);
        runs.set(key, pending);
      }
      const run = await pending;
      if (run.headSha !== headSha) throw new Error('Actions run HEAD does not match the failed PR HEAD');
      if (run.status !== 'completed') throw new Error('Actions run has not completed');
      if (!runsByKey.has(key)) runsByKey.set(key, { run, reference });
      // Without the attempt's job list there is nothing to match the failed check against.
      if (run.jobs.length === 0) throw new Error('Actions run attempt has no job list to verify the failed check');
      const unfinished = incompleteJobs(run);
      if (unfinished.length > 0) {
        throw new Error(`Actions run attempt list has unfinished or unknown jobs: ${
          unfinished.map((job) => `${job.databaseId} ${job.name} (${job.conclusion ?? job.status})`).join(', ')}`);
      }
      // A check that names a job must be matched to that job, never to another job of the same run.
      const failedJobs = reference.jobId === undefined
        ? run.jobs.filter(isFailedJob)
        : run.jobs.filter((job) => job.databaseId === reference.jobId && isFailedJob(job));
      if (failedJobs.length === 0) throw new Error('No failed job evidence is available');
      let seen = seenJobsByRun.get(key);
      if (!seen) { seen = new Set<number>(); seenJobsByRun.set(key, seen); }
      for (const job of failedJobs) seen.add(job.databaseId);
      const jobs = await processJobs(check.name, run, key, reference, failedJobs);
      result.checks.push({
        name: check.name,
        run: { id: run.databaseId, attempt: run.attempt, headSha: run.headSha, url: run.url },
        jobs,
      });
    } catch (error) {
      options?.signal?.throwIfAborted();
      result.unavailable.push({ name: check.name, url: check.url, reason: errorText(error) });
    }
  }
  for (const [key, { run, reference }] of runsByKey) {
    const seen = seenJobsByRun.get(key) ?? new Set<number>();
    const runFailedJobs = run.jobs.filter(isFailedJob);
    if (incompleteJobs(run).length > 0) continue;
    const unseen = runFailedJobs.filter((job) => !seen.has(job.databaseId));
    for (const job of unseen) {
      seen.add(job.databaseId);
      const jobs = await processJobs(job.name, run, key, reference, [job]);
      result.checks.push({
        name: job.name,
        run: { id: run.databaseId, attempt: run.attempt, headSha: run.headSha, url: run.url },
        jobs,
      });
    }
  }
  if (external.length > 0) result.external = external;
  if (result.checks.length === 0 && result.unavailable.length === 0) {
    result.unavailable.push({ name: 'CI', reason: external.length > 0
      ? 'Only checks without Actions logs failed; there is no Actions evidence to diagnose'
      : 'Failed check details are unavailable' });
  }
  result.complete = result.checks.length > 0 && result.unavailable.length === 0;
  return result;
}

export async function rerunPrCi(failure: PrCiFailure, cwd: string, options?: PrStatusFetchOptions, pullRequest?: GitHubPullRequestTarget): Promise<PrCiRerunResult> {
  const evidence = PrCiFailureSchema.parse(failure);
  const runs = [...new Map(evidence.checks.map(({ run }) => [run.url, {
    id: run.id, attempt: run.attempt, url: run.url,
  }])).values()];
  const result: PrCiRerunResult = { number: evidence.number, headSha: evidence.headSha, runs,
    success: false, failed: true };
  // Track each target's outcome so a partial send can be recorded and the untouched remainder distinguished.
  const runOutcomes: NonNullable<PrCiRerunResult['runOutcomes']> =
    runs.map(({ id, attempt }) => ({ id, attempt, status: 'notSent' as const }));
  try {
    if (!evidence.complete || evidence.unavailable.length > 0 || runs.length === 0) {
      throw new Error('Complete failure evidence is required to rerun CI');
    }
    // Validate every target before starting any side effect.
    for (const target of runs) {
      const current = await readRun(target.id, cwd, options, target.url, pullRequest);
      if (current.headSha !== evidence.headSha || current.attempt !== target.attempt
        || current.status !== 'completed' || ['success', 'neutral', 'skipped'].includes(current.conclusion ?? '')) {
        throw new Error('Actions run changed since investigation');
      }
    }
    for (const target of runs) {
      const output = await runPrCommand([
        'pr', 'view', pullRequest?.url ?? String(evidence.number), '--json',
        pullRequest === undefined ? 'number,headRefOid' : 'number,headRefOid,url',
      ], cwd, options);
      if (pullRequest !== undefined) assertGitHubPullRequestTarget(JSON.parse(output).url, pullRequest);
      const current = PrHeadSchema.parse(JSON.parse(output));
      if (current.number !== evidence.number) throw new Error('PR status response does not match the requested PR');
      if (current.headRefOid !== evidence.headSha) {
        // No send was attempted for this target or any later one.
        return { ...result, runOutcomes, headChanged: true,
          error: `PR HEAD changed from ${evidence.headSha} to ${current.headRefOid} before CI rerun` };
      }
      const outcome = runOutcomes.find((entry) => entry.id === target.id && entry.attempt === target.attempt)!;
      // The send may have reached GitHub even when the command fails; mark it unknown until it returns.
      outcome.status = 'unknown';
      try {
        await runPrCommand(['run', 'rerun', String(target.id), '--failed',
          ...(pullRequest === undefined ? [] : ['--repo', `${pullRequest.hostname}/${pullRequest.owner}/${pullRequest.repo}`])], cwd, options);
      } catch (error) {
        options?.signal?.throwIfAborted();
        // The rest stay `notSent`; this target stays `unknown` because the request may have been accepted.
        return { ...result, runOutcomes, error: errorText(error) };
      }
      outcome.status = 'delivered';
    }
    return { ...result, runOutcomes, success: true, failed: false };
  } catch (error) {
    options?.signal?.throwIfAborted();
    return { ...result, runOutcomes, error: errorText(error) };
  }
}

export async function readCiRerunStatus(
  status: PrStatus, value: PrCiRerun, cwd: string, options?: PrStatusFetchOptions,
  supersededRuns: ReadonlyMap<number, string> = new Map(),
  pullRequest?: GitHubPullRequestTarget,
): Promise<PrStatus['ci']> {
  const rerun = PrCiRerunSchema.parse(value);
  if (rerun.number !== status.number) throw new Error('CI rerun target no longer matches the PR');
  if (rerun.headSha !== status.headSha) {
    return { finished: false, passed: false, checks: status.ci.checks,
      rerunHeadChange: { reason: `PR HEAD changed from ${rerun.headSha} to ${status.headSha} after CI rerun` } };
  }
  let checks = status.ci.checks ?? [];
  let finished = true;
  let passed = true;
  let pendingTargets = 0;
  for (const target of rerun.runs) {
    if (target.url) {
      let reference: ReturnType<typeof actionsReference> | undefined;
      try { reference = actionsReference(target.url); }
      catch { /* Invalid references remain subject to the normal rerun validation. */ }
      if (reference?.id === target.id && supersededRuns.get(target.id) === reference.repository) continue;
    }
    pendingTargets++;
    const run = await readRun(target.id, cwd, options, target.url, pullRequest);
    if (run.headSha !== status.headSha) throw new Error('CI rerun HEAD does not match the PR');
    const completed = run.attempt > target.attempt && run.status === 'completed';
    const succeeded = completed && ['success', 'neutral', 'skipped'].includes(run.conclusion ?? '');
    checks = checks.map((check) => {
      if (check.kind !== 'CheckRun' || check.url === null) return check;
      let reference: ReturnType<typeof actionsReference>;
      try { reference = actionsReference(check.url); }
      catch { return check; }
      if (reference.id !== run.databaseId || reference.repository !== actionsReference(run.url).repository) return check;
      return { ...check, finished: completed, passed: succeeded };
    });
    finished = finished && completed;
    passed = passed && succeeded;
  }
  if (pendingTargets === 0) return status.ci;
  finished = finished && checks.length > 0 && checks.every((check) => check.finished);
  return { finished, passed: finished && passed && checks.every((check) => check.passed), checks };
}
