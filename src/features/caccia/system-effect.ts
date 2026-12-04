import type { SystemStepServicesOptions } from '../../core/workflow/system/system-step-services.js';
import type { PullRequestContext } from '../../core/workflow/pr-context.js';
import { detectVcsProvider } from '../../infra/git/detect.js';
import { PrHeadObservationMismatchError, type PrDetails, type PrExecutionContext } from '../../core/workflow/system/pr-execution-context.js';
import { getGitProvider, type GitProvider } from '../../infra/git/index.js';
import { resolveConfigValue } from '../../infra/config/index.js';
import { runGitCommandAbortable } from '../../infra/task/clone-exec.js';
import { buildSafeGitEnvironment } from '../../infra/task/git-environment.js';
import { buildGitMergeArgs } from '../../infra/task/git-merge-gate.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';
import { createLogger } from '../../shared/utils/debug.js';
import { toLocalBranchRef, toPullRequestBaseRef } from '../../shared/utils/gitBranchValidation.js';
import { checkForkThreats, toPublicThreatCheckComment } from '../merge/threat-check.js';
import { resolveMergeSettings } from '../merge/settings.js';
import { resolveCacciaSettings, runCaccia } from './index.js';
import { createCacciaOutput, type CacciaDisplayOptions } from './output.js';
import type { WorkflowExecutionEventSink } from '../tasks/execute/types.js';
import { parseGitHubPullRequestTarget } from '../../infra/github/pull-request-target.js';
import { CACCIA_GITHUB_TIMEOUT_MS, CacciaGitHubTimeoutError, hasCodeRabbitReviewThreads } from '../../infra/github/pr.js';

import { CacciaWorkflowError } from './workflow-report.js';

const log = createLogger('caccia-effect');
const HEAD_POLL_INTERVAL_MS = 2_000;

interface CacciaEffectOptions extends Omit<SystemStepServicesOptions, 'gitProvider'>, CacciaDisplayOptions {
  readonly eventSink?: WorkflowExecutionEventSink;
  readonly gitProvider?: GitProvider;
  readonly prContext?: PullRequestContext;
}

function assertPrIdentity(context: PrExecutionContext, details: PrDetails): void {
  if (context.prNumber !== details.number || context.headBranch !== details.headBranch
    || context.baseBranch !== details.baseBranch || context.headRepositoryUrl !== details.headRepositoryUrl
    || JSON.stringify(context.headRepositoryPushUrls) !== JSON.stringify(details.headRepositoryPushUrls)) {
    throw new Error('Pull request identity changed during Caccia execution');
  }
}

async function awaitGitHub<T>(operation: (signal: AbortSignal) => T | Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    // Start in the race so a provider throwing synchronously also settles it.
    const result = await Promise.race([interrupted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation(signal);
    })]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function withGitHubDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  callerSignal: AbortSignal | undefined,
  timeoutError: () => Error,
): Promise<T> {
  const controller = new AbortController();
  const signal = callerSignal === undefined ? controller.signal : AbortSignal.any([callerSignal, controller.signal]);
  const timeout = setTimeout(() => controller.abort(timeoutError()), CACCIA_GITHUB_TIMEOUT_MS);
  try {
    return await operation(signal);
  } finally {
    clearTimeout(timeout);
  }
}

async function waitForExpectedPrHead(
  provider: GitProvider,
  context: PrExecutionContext,
  projectCwd: string,
  expectedHeadSha: string,
  failureMessage: string,
  callerSignal: AbortSignal | undefined,
): Promise<void> {
  if (!provider.fetchPrDetails) throw new Error('PR details are not supported by this Git provider');
  const fetchPrDetails = provider.fetchPrDetails.bind(provider);
  const deadline = Date.now() + CACCIA_GITHUB_TIMEOUT_MS;
  let lastObservedHead: string | undefined;
  const timeoutError = (): Error => new CacciaGitHubTimeoutError(
    `${failureMessage} (expected ${expectedHeadSha}, ${lastObservedHead === undefined
      ? 'no PR head was fetched' : `last observed ${lastObservedHead}`})`,
  );
  await withGitHubDeadline(async (signal) => {
    while (true) {
      signal.throwIfAborted();
      let headMatches = false;
      try {
        const details = await awaitGitHub(
          (requestSignal) => fetchPrDetails(context.prNumber, projectCwd, requestSignal), signal,
        );
        signal.throwIfAborted();
        assertPrIdentity(context, details);
        lastObservedHead = details.headSha;
        headMatches = details.headSha === expectedHeadSha;
      } catch (error) {
        if (!(error instanceof PrHeadObservationMismatchError)) throw error;
        lastObservedHead = `${error.lastHeadSha} (inconsistent with ${error.firstHeadSha})`;
      }
      signal.throwIfAborted();
      if (Date.now() >= deadline) throw timeoutError();
      if (headMatches) return;
      await new Promise<void>((resolve, reject) => {
        const abort = (): void => {
          clearTimeout(pollTimer);
          reject(signal.reason);
        };
        const pollTimer = setTimeout(() => {
          signal.removeEventListener('abort', abort);
          resolve();
        }, Math.min(HEAD_POLL_INTERVAL_MS, deadline - Date.now()));
        signal.addEventListener('abort', abort, { once: true });
      });
    }
  }, callerSignal, timeoutError);
}

async function recordSkippedHead(options: CacciaEffectOptions, headSha: string, isGitHub: boolean): Promise<void> {
  const context = options.prExecutionContext;
  const recorder = options.prMergePushRecorder;
  if (!context || !recorder) return;
  const provider = options.gitProvider ?? getGitProvider();
  if (isGitHub) {
    await waitForExpectedPrHead(provider, context, options.projectCwd, headSha,
      'Pull request head changed before Caccia was skipped', options.abortSignal);
  } else {
    if (!provider.fetchPrDetails) throw new Error('PR details are not supported by this Git provider');
    const latest = await provider.fetchPrDetails(context.prNumber, options.projectCwd, options.abortSignal);
    assertPrIdentity(context, latest);
    if (latest.headSha !== headSha) throw new Error('Pull request head changed before Caccia was skipped');
  }
  recorder.record(headSha, headSha, context);
}

export async function cacciaEffect(
  options: CacciaEffectOptions,
  prNumber: number,
): Promise<Record<string, unknown>> {
  try {
    const context = options.prExecutionContext;
    const prContext = context ?? options.prContext;
    if (!prContext || prContext.prNumber !== prNumber || options.cwd === options.projectCwd) {
      throw new Error('A matching isolated PR execution context is required');
    }
    const env = await buildSafeGitEnvironment(options.cwd, { ...options, allowGitFilters: false });
    const git = (args: string[]) => runGitCommandAbortable(options.cwd, args, options.abortSignal, env);
    if ((await git(['symbolic-ref', '--short', 'HEAD'])).stdout.trim() !== prContext.headBranch) {
      throw new Error('PR clone is on a different head branch');
    }
    const initialHeadSha = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    const settings = resolveCacciaSettings(resolveConfigValue(options.projectCwd, 'caccia'));
    const isGitHub = (resolveConfigValue(options.projectCwd, 'vcsProvider') ?? detectVcsProvider(options.projectCwd)) === 'github';
    if (!settings.enabled) {
      await recordSkippedHead(options, initialHeadSha, isGitHub);
      return { success: true, failed: false, outcome: 'skipped', headSha: initialHeadSha,
        unresolvedCount: 0, skipReason: 'config_disabled', reason: 'Caccia is disabled in configuration' };
    }
    if (!isGitHub) {
      await recordSkippedHead(options, initialHeadSha, isGitHub);
      return { success: true, failed: false, outcome: 'skipped', headSha: initialHeadSha,
        unresolvedCount: 0, skipReason: 'github_unavailable', reason: 'GitHub is required for the Caccia effect' };
    }
    if (!context) throw new Error('GitHub PR execution metadata is required for Caccia');
    const provider = options.gitProvider ?? getGitProvider();
    const fetchPrDetails = provider.fetchPrDetails?.bind(provider);
    if (!fetchPrDetails) throw new Error('PR details are not supported by this Git provider');
    await waitForExpectedPrHead(provider, context, options.projectCwd, initialHeadSha,
      'Pull request head changed before Caccia execution', options.abortSignal);
    const pullRequest = context.prUrl === undefined ? undefined : parseGitHubPullRequestTarget(context.prUrl);
    const hasReviewThreads = await hasCodeRabbitReviewThreads(
      prNumber, options.projectCwd, initialHeadSha, options.abortSignal, pullRequest,
    );
    let expectedHeadSha = initialHeadSha;
    const result = !hasReviewThreads ? {
      outcome: 'skipped' as const, headSha: initialHeadSha, unresolvedCount: 0,
      skipReason: 'no_review_threads' as const, reason: 'No unresolved CodeRabbit review threads',
    } : await runCaccia({
      entry: 'linked', prNumber, projectCwd: options.projectCwd, settings,
      ...(pullRequest === undefined ? {} : { pullRequest }),
      expectedInitialHeadSha: initialHeadSha, abortSignal: options.abortSignal,
      onPushedHead: (headSha) => {
        options.prMergePushRecorder?.record(headSha, expectedHeadSha, context);
        expectedHeadSha = headSha;
      },
      outputMode: options.outputMode, taskPrefix: options.taskPrefix,
      eventSink: options.eventSink,
      taskColorIndex: options.taskColorIndex, taskDisplayLabel: options.taskDisplayLabel,
    });
    if (result.outcome === 'not_run') throw new Error('Enabled Caccia did not execute');
    if (result.skipReason === 'github_unavailable') {
      await recordSkippedHead(options, initialHeadSha, isGitHub);
      return { success: true, failed: false, outcome: result.outcome, headSha: initialHeadSha,
        unresolvedCount: result.unresolvedCount, skipReason: result.skipReason, reason: result.reason ?? null };
    }
    const latest = await withGitHubDeadline(
      (signal) => awaitGitHub((requestSignal) => fetchPrDetails(prNumber, options.projectCwd, requestSignal), signal),
      options.abortSignal,
      () => new CacciaGitHubTimeoutError(`Timed out waiting for pull request #${prNumber} details after Caccia review`),
    );
    assertPrIdentity(context, latest);
    // 初回待機だけで終了した結果にはpushがないため、開始時のheadを検証して補う。
    if (result.headSha === undefined && result.skipReason !== 'initial_review_unavailable') {
      throw new Error('Caccia result is missing its head SHA');
    }
    const headSha = result.headSha ?? initialHeadSha;
    if (headSha !== expectedHeadSha || latest.headSha !== headSha) throw new Error('Pull request head changed after Caccia review');
    if (headSha !== initialHeadSha) {
      if (!options.prGitOperations) throw new Error('PR Git operations are required for Caccia synchronization');
      await options.prGitOperations.fetch('origin', toLocalBranchRef(context.headBranch));
      if ((await git(['rev-parse', 'FETCH_HEAD'])).stdout.trim() !== headSha) {
        throw new Error('Pull request head changed during Caccia synchronization');
      }
      await git(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff-only', ref: 'FETCH_HEAD' }));
      if ((await git(['rev-parse', 'HEAD'])).stdout.trim() !== headSha) {
        throw new Error('Pull request head changed during Caccia synchronization');
      }
      if (!latest.sameRepository) {
        await options.prGitOperations.fetch('base',
          `${toLocalBranchRef(context.baseBranch)}:${toPullRequestBaseRef(context.baseBranch)}`);
        const maxDiffBytes = context.threatCheckMaxDiffBytes
          ?? resolveMergeSettings(resolveConfigValue(options.projectCwd, 'merge')).threatCheckMaxDiffBytes;
        const check = await checkForkThreats({
          cwd: options.cwd, projectCwd: options.projectCwd, baseRef: toPullRequestBaseRef(context.baseBranch),
          maxDiffBytes, abortSignal: options.abortSignal,
        });
        options.abortSignal?.throwIfAborted();
        if (!check.passed) {
          const body = toPublicThreatCheckComment(check.comment);
          const commentOnPr = provider.commentOnPrAbortable?.bind(provider);
          const comment = commentOnPr === undefined
            ? provider.commentOnPr(prNumber, body, options.projectCwd)
            : await withGitHubDeadline(
              (signal) => awaitGitHub((requestSignal) => commentOnPr(prNumber, body, options.projectCwd, requestSignal), signal),
              options.abortSignal,
              () => new CacciaGitHubTimeoutError(`Timed out posting the Caccia threat check to pull request #${prNumber}`),
            );
          if (!comment.success) throw new Error(comment.error);
          throw new Error('Fork threat check failed after Caccia changes');
        }
      }
    }
    if (expectedHeadSha === initialHeadSha) {
      options.prMergePushRecorder?.record(headSha, headSha, context);
    }
    if (!hasReviewThreads) {
      const out = createCacciaOutput({
        outputMode: options.outputMode ?? 'terminal',
        taskPrefix: options.taskPrefix,
        taskColorIndex: options.taskColorIndex,
        taskDisplayLabel: options.taskDisplayLabel,
      }, resolveConfigValue(options.projectCwd, 'language'));
      out.result({ outcome: result.outcome, unresolvedCount: result.unresolvedCount, reason: result.reason });
    }
    return { success: true, failed: false, outcome: result.outcome, headSha,
      unresolvedCount: result.unresolvedCount, skipReason: result.skipReason ?? null, reason: result.reason ?? null };
  } catch (error) {
    log.error('Caccia effect failed', { prNumber, error: getErrorMessage(error) });
    return { success: false, failed: true,
      ...(error instanceof CacciaGitHubTimeoutError ? { timedOut: true } : {}),
      error: error instanceof CacciaWorkflowError ? error.message : safeExternalErrorMessage(error).replaceAll('@', '＠') };
  }
}
