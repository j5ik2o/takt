import type { WorkflowConfig } from '../../../core/models/index.js';
import { mkdirSync } from 'node:fs';
import { generateSessionId } from '../../../infra/fs/index.js';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { RunPaths } from '../../../core/workflow/run/run-paths.js';
import {
  buildRunPaths,
  buildRunPathsFromRunsDirectory,
} from '../../../core/workflow/run/run-paths.js';
import type {
  RunResumeSource,
} from '../../../core/workflow/run/run-meta.js';
import { generateExecutionReportDir } from '../../../core/workflow/run/run-slug.js';
import {
  generateReportDir,
  isValidReportDirName,
} from '../../../shared/utils/index.js';
import {
  RunMetaManager,
  type RunMetaManagerOptions,
} from './runMeta.js';
import {
  RunCleanupError,
  type WorkflowRunExecutionControl,
  type WorkflowRunExecutionHandle,
} from './workflowRunExecution.js';
import {
  createFileWorkflowRunTerminalPublisher,
} from './fileWorkflowRunTerminalPublisher.js';
import type {
  WorkflowTerminalPayloadFactory,
} from './workflowTerminalPayload.js';
import type { WorkflowResumePoint } from '../../../core/models/types.js';
import {
  decideCiRecoveryRequeue,
  markCiRecoveryTargetCreated,
} from '../../../infra/workflow/system/ci-recovery-lineage.js';
import {
  beginCiRecoveryRun,
  markCiRecoveryTarget,
  publishCiRecoveryReference,
  publishCiRecoverySelection,
  readCiRecoveryConfirmedResult,
  readCiRecoveryLedgerForResume,
  readCiRecoveryStoredReference,
  releaseCiRecoveryContinuation,
  recordCiRecoveryRunLink,
  recordCiRecoveryTerminalResult,
  resolveCiRecoveryTipSource,
  selectCiRecoveryTarget,
  type CiRecoveryReference,
  type CiRecoveryTerminalResult,
} from '../../../infra/workflow/system/ci-recovery-ledger.js';
export interface WorkflowRunExecutionContext {
  readonly workflowConfig: WorkflowConfig;
  readonly runPaths: RunPaths;
  readonly resumeSource?: RunResumeSource;
  readonly terminalPayloads: WorkflowTerminalPayloadFactory;
}

export interface WorkflowRunLifecycleCompositionInput {
  readonly cwd: string;
  readonly runPathsDirectory?: string;
}

export interface WorkflowRunBootstrap {
  readonly runSlug: string;
  readonly runPaths: RunPaths;
  readonly startedAt: string;
  readonly sessionId: string;
  publishRunMeta(input: {
    readonly runPaths: RunPaths;
    readonly task: string;
    readonly workflowName: string;
    readonly resumeSource?: RunResumeSource;
    readonly options?: RunMetaManagerOptions;
  }): RunMetaManager;
}

export interface WorkflowRunExecutionBinding {
  readonly execution: Pick<WorkflowRunExecutionHandle, 'run'>;
}

/**
 * #292 requeue lineage: proof that this run reopens the single target first selected for the same recovery
 * request. It is present only when the ledger reused the request key with a matching source, checkpoint and owner
 * token and the target directory already existed, so the execution boundary may load the already published bundle
 * instead of reserving a new one. Absent for a first selection or any refused/ambiguous request.
 */
export interface WorkflowRunReopenedTarget {
  readonly recoveryRunId: string;
  readonly requestKey: string;
  readonly ownerToken: string;
  readonly ownerGeneration: number;
  readonly checkpointHash: string;
  readonly targetSlug: string;
}

export interface WorkflowRunHandle {
  readonly runSlug: string;
  readonly runPaths: RunPaths;
  readonly bootstrap: WorkflowRunBootstrap;
  /** Set only when a requeue reopened the target already selected for this request (see {@link WorkflowRunReopenedTarget}). */
  readonly reopenedTarget?: WorkflowRunReopenedTarget;
  /**
   * Set only when a repeated request resolved to the current tip's already saved terminal result. The caller must
   * return this result without starting the engine; the handle's bootstrap/finish cannot be used.
   */
  readonly confirmedResult?: CiRecoveryTerminalResult['result'];
  /** Evidence of the saved result, used to recognise an outer completion of the same request. */
  readonly confirmedEvidence?: {
    readonly recoveryRunId: string;
    readonly requestKey: string;
    readonly resultContentHash: string;
  };
  bindExecution(
    context: Omit<WorkflowRunExecutionContext, 'runPaths'>,
  ): Promise<WorkflowRunExecutionBinding>;
  finish: WorkflowRunExecutionHandle['finish'];
}

export interface WorkflowRunLifecycleComposition {
  readonly lifecycle: WorkflowRunLifecyclePort;
}

export interface WorkflowRunLifecyclePort {
  beginRun(input: {
    readonly workflowConfig: WorkflowConfig;
    readonly task: string;
    readonly requestedRunSlug?: string;
    readonly resumeSource?: RunResumeSource;
    /** #292 requeue lineage: the saved checkpoint the request key is derived from. */
    readonly resumePoint?: WorkflowResumePoint;
    /** #292 requeue lineage: repository identity and PR the canonical ledger is opened for. */
    readonly recoveryTarget?: { readonly repository: string; readonly prNumber: number };
  }): Promise<WorkflowRunHandle>;
}

export function createWorkflowRunLifecycle(
  input: WorkflowRunLifecycleCompositionInput,
): WorkflowRunLifecycleComposition {
  const lifecycle = new WorkflowRunLifecycleAdapter(input);
  return Object.freeze({
    lifecycle: Object.freeze({
      beginRun: (
        runInput: Parameters<WorkflowRunLifecyclePort['beginRun']>[0],
      ) => {
        const startedAt = new Date().toISOString();
        return lifecycle.beginRun({
          ...runInput,
          startedAt,
          sessionId: generateSessionId(),
        });
      },
    }),
  });
}

class WorkflowRunLifecycleAdapter {
  readonly #cwd: string;
  readonly #runPathsDirectory: string | undefined;

  constructor(input: WorkflowRunLifecycleCompositionInput) {
    this.#cwd = input.cwd;
    this.#runPathsDirectory = input.runPathsDirectory;
  }

  async beginRun(input: {
    readonly workflowConfig: WorkflowConfig;
    readonly task: string;
    readonly requestedRunSlug?: string;
    readonly resumeSource?: RunResumeSource;
    readonly resumePoint?: WorkflowResumePoint;
    readonly recoveryTarget?: { readonly repository: string; readonly prNumber: number };
    readonly startedAt: string;
    readonly sessionId: string;
  }): Promise<WorkflowRunHandle> {
    // #292 "回復ごとの単一記録": a run that restarts a saved run from a saved checkpoint is a managed continuation.
    // Its CI actions may run only against the one canonical record. The reference is published before the run
    // becomes executable; if that publication fails before anything is written, no action may start.
    const isContinuation = input.resumePoint !== undefined && input.recoveryTarget !== undefined
      && input.resumeSource?.sourceRunSlug !== undefined;
    const initialRunSlug = this.resolveRunSlug({
      task: input.task,
      ...(input.requestedRunSlug === undefined
        ? {}
        : { requestedRunSlug: input.requestedRunSlug }),
      ...(input.resumeSource === undefined
        ? {}
        : { resumeSource: input.resumeSource }),
    });
    // #292 requeue lineage: consume the request key and resolve the single target before the directory is created.
    let lineage: { requestKey: string; ownerToken: string; readonly sourceSlug: string } | undefined;
    let targetSlug = initialRunSlug;
    let reopenExistingTarget = false;
    let reopenedTarget: WorkflowRunReopenedTarget | undefined;
    // #292 requeue lineage (design `b58876c0`, "後続の検索と公開" / "修正最大2回、再実行最大1回を系譜全体で数え"):
    // a requeue that carries a source run and a PR recovery target continues that recovery only when the source's
    // recovery record exists. Its presence — not the checkpoint alone — is what marks a managed continuation: the
    // target inherits the source's consumed fix/rerun state so an already-consumed action is never re-run. A requeue
    // with no source record is a normal run (merge clone / Caccia / daemon run log) and is never pulled into the
    // managed path by the presence of a PR context or a checkpoint. An unreadable source record stops before any
    // target is created, and the managed engine/system boundaries still stop when an action lacks its record.
    const hasRecoverySource = input.resumeSource?.sourceRunSlug !== undefined && input.recoveryTarget !== undefined;
    const runsDirectoryForTarget = this.#runPathsDirectory ?? join(this.#cwd, '.takt', 'runs');
    let managedContinuation: { readonly sourceRunPaths: RunPaths; readonly sourceRunSlug: string;
      /** The record the selection is made in (the canonical one, even when this run's source is itself a target). */
      readonly canonicalRunPaths: RunPaths;
      /** That record's own recovery id (A); never this run's source slug. */
      readonly canonicalRecoveryRunId: string } | undefined;
    if (hasRecoverySource) {
      const sourceRunSlug = input.resumeSource!.sourceRunSlug!;
      const sourcePaths = buildRunPathsFromRunsDirectory(runsDirectoryForTarget, sourceRunSlug);
      // Reading first makes an unreadable source throw here, before `reserveRunDirectory` creates a target. A source
      // that is itself a released continuation is admitted only as the origin of the next selection: its own
      // reference is checked, and the selection then runs in the record under it. Actions keep the closure refusal.
      const sourceTip = await resolveCiRecoveryTipSource(sourcePaths);
      const sourceLedger = sourceTip !== undefined
        ? { record: sourceTip.record, refusal: { fix: undefined, rerun: undefined } }
        : await readCiRecoveryLedgerForResume({ runPaths: sourcePaths, recoveryRunId: sourceRunSlug });
      if (sourceLedger !== undefined) {
        const canonicalRunPaths = sourceTip === undefined
          ? sourcePaths
          : buildRunPathsFromRunsDirectory(runsDirectoryForTarget, sourceTip.record.recoveryRunId);
        managedContinuation = { sourceRunPaths: sourcePaths, sourceRunSlug, canonicalRunPaths,
          canonicalRecoveryRunId: sourceLedger.record.recoveryRunId };
        if (input.resumePoint !== undefined) {
          // A saved checkpoint forms the request key, so the same request resolves the target it first chose and
          // an already published target is reopened instead of reserving a new directory.
          const decision = await decideCiRecoveryRequeue({
            runPaths: managedContinuation.canonicalRunPaths, recoveryRunId: managedContinuation.canonicalRecoveryRunId,
            source: input.resumeSource!, resumePoint: input.resumePoint,
            repository: input.recoveryTarget!.repository, prNumber: input.recoveryTarget!.prNumber,
          }, initialRunSlug);
          if (decision.kind === 'refuse') throw new Error(`CI recovery requeue refused: ${decision.reason}`);
          if (decision.kind === 'select') {
            lineage = { requestKey: decision.requestKey, ownerToken: decision.ownerToken, sourceSlug: sourceRunSlug };
          } else if (decision.kind === 'reuse' && decision.entry.closed) {
            // The same request under the current tip already released its target. Return its confirmed result only
            // when the canonical record and the run's own stored result agree; otherwise stop. Nothing is started,
            // reserved, overwritten or reopened, and no run directory is created for this attempt.
            const confirmed = await readCiRecoveryConfirmedResult({
              requestKey: decision.requestKey,
              canonicalRunPaths: managedContinuation.canonicalRunPaths,
              recoveryRunId: managedContinuation.canonicalRecoveryRunId,
              runsDirectory: runsDirectoryForTarget,
            });
            if (confirmed === undefined) {
              throw new Error('CI recovery request was already released but its confirmed result is unavailable');
            }
            return Object.freeze({
              runSlug: confirmed.targetSlug,
              confirmedEvidence: confirmed.evidence,
              runPaths: buildRunPathsFromRunsDirectory(runsDirectoryForTarget, confirmed.targetSlug),
              bootstrap: Object.freeze({ runSlug: confirmed.targetSlug,
                runPaths: buildRunPathsFromRunsDirectory(runsDirectoryForTarget, confirmed.targetSlug),
                startedAt: input.startedAt, sessionId: input.sessionId,
                publishRunMeta: () => { throw new Error('A confirmed CI recovery result cannot be republished'); } }),
              bindExecution: async () => { throw new Error('A confirmed CI recovery result cannot be executed'); },
              finish: async () => { throw new Error('A confirmed CI recovery result cannot be finished again'); },
              confirmedResult: confirmed.result,
            });
          } else if (decision.kind === 'reuse') {
            targetSlug = decision.targetSlug;
            reopenExistingTarget = decision.entry.targetCreated;
            lineage = { requestKey: decision.requestKey, ownerToken: decision.ownerToken, sourceSlug: sourceRunSlug };
            if (reopenExistingTarget) {
              reopenedTarget = {
                recoveryRunId: decision.entry.sourceSlug, requestKey: decision.entry.requestKey,
                ownerToken: decision.entry.ownerToken, ownerGeneration: decision.entry.ownerGeneration,
                checkpointHash: decision.entry.checkpointHash, targetSlug: decision.entry.targetSlug,
              };
            }
          }
        }
        // Without a saved checkpoint there is no request key, so a fresh target is reserved below; the inherited
        // `continuation` marker still stops managed actions that cannot prove the checkpoint.
      }
    }
    // A managed continuation that could not resolve its canonical record stops before reserving any target directory.
    if (isContinuation && managedContinuation === undefined) {
      throw new Error('CI recovery continuation refused: the saved source run has no recovery record');
    }
    const runPaths = reopenExistingTarget
      ? buildRunPathsFromRunsDirectory(runsDirectoryForTarget, targetSlug)
      : this.reserveRunDirectory({
        initialRunSlug: targetSlug,
        task: input.task,
        requestedRunSlug: input.requestedRunSlug === undefined ? undefined : targetSlug,
      });
    if (lineage !== undefined) {
      await markCiRecoveryTargetCreated({
        runPaths: managedContinuation?.canonicalRunPaths
          ?? buildRunPathsFromRunsDirectory(runsDirectoryForTarget, lineage.sourceSlug),
        recoveryRunId: managedContinuation?.canonicalRunPaths.slug ?? lineage.sourceSlug,
        requestKey: lineage.requestKey, ownerToken: lineage.ownerToken,
      });
    }
    if (managedContinuation !== undefined) {
      // #292 "回復ごとの単一記録": the target keeps a reference to the canonical source record, never a copy of
      // its consumption. It is published after the target directory is reserved and before the bootstrap, so the
      // target's ledger actions resolve to the one record and slots/effects cannot split across targets. A
      // continuation whose source record or owner proof is missing stops here, before any action.
      // The record keeps its own recovery id (A) even when this run starts from a target (B); the decision above
      // already returned that record, so the ledger is read by the id it carries, never by the caller's slug.
      const ledger = await readCiRecoveryLedgerForResume({
        runPaths: managedContinuation.canonicalRunPaths, recoveryRunId: managedContinuation.canonicalRecoveryRunId,
      });
      if (ledger === undefined) throw new Error('CI recovery continuation refused: source record is unavailable');
      const owned = lineage;
      const entry = owned === undefined
        ? undefined
        : (ledger.record.lineage ?? []).find((candidate) => candidate.requestKey === owned.requestKey
          && candidate.targetSlug === runPaths.slug && candidate.ownerToken === owned.ownerToken);
      if (owned !== undefined && entry === undefined) {
        throw new Error('CI recovery continuation refused: selected target is not recorded for this request');
      }
      if (entry !== undefined && entry.closed) {
        throw new Error('CI recovery continuation refused: selected target was already closed by its owner');
      }
      const referenceBase = {
        format: 'takt.ci-recovery-reference/1' as const,
        // The saved run the request came from (B) and the physical record that owns it (A) are separate: a
        // continuation requested from a target still resolves its actions through A's one record.
        sourceSlug: managedContinuation.sourceRunSlug,
        ledgerSlug: managedContinuation.canonicalRunPaths.slug,
        recoveryRunId: ledger.record.recoveryRunId,
        repository: ledger.record.repository,
        prNumber: ledger.record.prNumber,
        targetSlug: runPaths.slug,
      };
      let reference: CiRecoveryReference;
      if (lineage !== undefined && entry !== undefined) {
        reference = { ...referenceBase, ownerToken: lineage.ownerToken, ownerGeneration: entry.ownerGeneration,
          requestKey: lineage.requestKey, checkpointHash: entry.checkpointHash, checkpoint: true };
      } else if (lineage !== undefined) {
        // A reopened checkpoint-less continuation: its request was recorded by an earlier attempt of this same run.
        reference = { ...referenceBase, ownerToken: lineage.ownerToken, ownerGeneration: 1,
          requestKey: lineage.requestKey, checkpoint: false };
      } else {
        // No saved checkpoint has no request key to select a target under the lineage lock. The continuation still
        // must not own a second record: it publishes a checkpoint-less reference that resolves to the canonical
        // record, and every action stops until a saved checkpoint proves the continuation.
        const requestKey = `continuation:${managedContinuation.sourceRunSlug}:${runPaths.slug}`;
        const ownerToken = createHash('sha256').update(requestKey).digest('hex').slice(0, 32);
        const checkpointHash = createHash('sha256').update(`continuation-checkpoint:${requestKey}`).digest('hex');
        const selected = await selectCiRecoveryTarget({
          runPaths: managedContinuation.canonicalRunPaths, recoveryRunId: ledger.record.recoveryRunId,
          requestKey, sourceSlug: managedContinuation.sourceRunSlug, checkpointHash,
          resumeMode: input.resumeSource!.resumeMode, targetSlug: runPaths.slug, ownerToken,
        });
        if (!selected.ok) throw new Error(`CI recovery continuation refused: ${selected.reason}`);
        await markCiRecoveryTargetCreated({
          runPaths: managedContinuation.canonicalRunPaths, recoveryRunId: ledger.record.recoveryRunId,
          requestKey, ownerToken: selected.entry.ownerToken,
        });
        lineage = { requestKey, ownerToken: selected.entry.ownerToken, sourceSlug: managedContinuation.sourceRunSlug };
        reference = { ...referenceBase, ownerToken: selected.entry.ownerToken,
          ownerGeneration: selected.entry.ownerGeneration, requestKey, checkpointHash, checkpoint: false };
      }
      // "継続の確定": the confirmed selection is published durably, before the handle exists, so any later action of
      // this run identifies the continuation even if its reference is never written or is removed. The record is
      // opened first so its run link (this run, the saved run it restarts) is part of the same confirmed state.
      // The record keeps its own recovery id; this run's meta only names the saved run it restarts.
      await beginCiRecoveryRun({
        runPaths: managedContinuation.canonicalRunPaths, recoveryRunId: ledger.record.recoveryRunId,
        repository: ledger.record.repository, prNumber: ledger.record.prNumber, runMetaPath: runPaths.metaAbs,
      });
      await publishCiRecoverySelection({
        runPaths,
        selection: {
          format: 'takt.ci-recovery-selection/1', sourceSlug: managedContinuation.sourceRunSlug,
          recoveryRunId: ledger.record.recoveryRunId, targetSlug: runPaths.slug,
          ownerToken: reference.ownerToken, ownerGeneration: reference.ownerGeneration,
          checkpoint: reference.checkpoint,
        },
      });
      recordCiRecoveryRunLink({
        runPaths, runSlug: runPaths.slug, sourceSlug: managedContinuation.sourceRunSlug,
        resumeMode: input.resumeSource!.resumeMode, task: input.task,
        workflow: input.workflowConfig.name, startedAt: input.startedAt,
      });
      await publishCiRecoveryReference({ runPaths, reference });
      if (lineage !== undefined) {
        const published = await markCiRecoveryTarget({
          runPaths: managedContinuation.canonicalRunPaths,
          recoveryRunId: ledger.record.recoveryRunId,
          requestKey: lineage.requestKey,
          ownerToken: lineage.ownerToken,
          published: true,
        });
        if (!published.ok) {
          throw new Error(`CI recovery continuation publication could not be confirmed: ${published.reason}`);
        }
      }
    }
    const abortController = new AbortController();
    const terminalPublisher = createFileWorkflowRunTerminalPublisher({
      runPaths,
    });
    let runMetaManager: RunMetaManager | undefined;
    let bound = false;
    let finished = false;

    const finish: WorkflowRunExecutionHandle['finish'] = async (
      outcome,
      payload,
    ) => {
      if (finished) {
        throw new Error(`Workflow run "${runPaths.slug}" is already finished`);
      }
      finished = true;
      let committed: Awaited<ReturnType<typeof terminalPublisher.finish>>
        | undefined;
      let publicationError: unknown;
      // #292 "確定直後の中断": the run's own terminal result is saved first, then the terminal record is published, then
      // the ownership is released. A repeat of the same request is answered only from the saved result.
      if (managedContinuation !== undefined) {
        const reference = readCiRecoveryStoredReference(runPaths);
        if (reference?.requestKey === undefined) {
          throw new Error('CI recovery continuation has no stored request key to record its terminal result');
        }
        if (outcome.status === 'completed') {
          await recordCiRecoveryTerminalResult({
            runPaths,
            result: {
              format: 'takt.ci-recovery-terminal-result/1', requestKey: reference.requestKey,
              recoveryRunId: reference.recoveryRunId, targetSlug: runPaths.slug,
              ownerGeneration: reference.ownerGeneration,
              runStatus: 'completed',
              result: {
                success: true,
                ...(payload.reason === undefined ? {} : { reason: payload.reason }),
                runDirectory: runPaths.runRootAbs,
                reportDirectory: runPaths.reportsAbs,
                ndjsonLogPath: join(runPaths.logsAbs, payload.ndjsonLogFile),
                iterations: payload.iterations,
                ...(outcome.workflowHasCaccia === undefined ? {} : { workflowHasCaccia: outcome.workflowHasCaccia }),
              },
            },
          });
        }
      }
      try {
        committed = await terminalPublisher.finish(outcome, payload);
      } catch (error) {
        publicationError = error;
      }
      const cleanupIssues: RunCleanupError[] = [];
      if (publicationError !== undefined) {
        throw combineErrors(publicationError, cleanupIssues);
      }
      if (committed === undefined) {
        throw new Error('File terminal commit receipt is missing');
      }
      // Release only after the save and the terminal record, in that order; the ledger re-checks the saved result.
      if (outcome.status === 'completed' && managedContinuation !== undefined) {
        const stored = readCiRecoveryStoredReference(runPaths);
        const canonicalRunPaths = stored === undefined
          ? managedContinuation.sourceRunPaths
          : buildRunPathsFromRunsDirectory(runsDirectoryForTarget, stored.ledgerSlug ?? stored.sourceSlug);
        const released = await releaseCiRecoveryContinuation({ runPaths, canonicalRunPaths });
        if (!released.ok) throw new Error(`CI recovery continuation could not be released: ${released.reason}`);
      }
      return Object.freeze({
        receipt: committed.receipt,
        issues: Object.freeze([
          ...committed.issues,
          ...cleanupIssues,
        ]),
      });
    };

    return Object.freeze({
      runSlug: runPaths.slug,
      runPaths,
      bootstrap: Object.freeze({
        runSlug: runPaths.slug,
        runPaths,
        startedAt: input.startedAt,
        sessionId: input.sessionId,
        publishRunMeta: (
          metaInput: Parameters<
            WorkflowRunBootstrap['publishRunMeta']
          >[0],
        ) => {
          assertRunPathsIdentity(metaInput.runPaths, runPaths);
          if (runMetaManager !== undefined) {
            return runMetaManager;
          }
          const effectiveResumeSource = metaInput.resumeSource
            ?? (managedContinuation === undefined
              ? undefined
              : {
                  sourceRunSlug: managedContinuation.sourceRunSlug,
                  resumeMode: input.resumeSource!.resumeMode,
                });
          const manager = new RunMetaManager(
            metaInput.runPaths,
            metaInput.task,
            metaInput.workflowName,
            effectiveResumeSource,
            {
              ...metaInput.options,
              startTime: input.startedAt,
            },
          );
          runMetaManager = manager;
          return manager;
        },
      }),
      bindExecution: async (
        _context: Omit<WorkflowRunExecutionContext, 'runPaths'>,
      ) => {
        if (bound) {
          throw new Error(
            `Workflow run "${runPaths.slug}" is already bound`,
          );
        }
        bound = true;
        const executionControl = createWorkflowRunExecutionControl(
          abortController,
        );
        return {
          execution: {
            run: async <T>(
              operation: (
                control: WorkflowRunExecutionControl,
              ) => Promise<T>,
            ): Promise<T> => operation(executionControl),
          },
        };
      },
      finish,
      ...(reopenedTarget === undefined ? {} : { reopenedTarget }),
    });
  }

  private resolveRunSlug(input: {
    readonly task: string;
    readonly requestedRunSlug?: string;
    readonly resumeSource?: RunResumeSource;
  }): string {
    const runSlug = requireValidRunSlug(
      input.requestedRunSlug
        ?? (input.resumeSource?.sourceRunSlug === undefined
          ? generateReportDir(input.task)
          : generateExecutionReportDir(this.#cwd, input.task)),
    );
    if (input.resumeSource?.sourceRunSlug === runSlug) {
      throw new Error(
        `Workflow resume requires distinct source and target run slugs: "${runSlug}"`,
      );
    }
    return runSlug;
  }

  private reserveRunDirectory(input: {
    readonly initialRunSlug: string;
    readonly task: string;
    readonly requestedRunSlug?: string;
  }): RunPaths {
    const runPathsDirectory = this.#runPathsDirectory ?? join(this.#cwd, '.takt', 'runs');
    mkdirSync(runPathsDirectory, { recursive: true });
    let runSlug = input.initialRunSlug;
    while (true) {
      const runPaths = this.#runPathsDirectory === undefined
        ? buildRunPaths(this.#cwd, runSlug)
        : buildRunPathsFromRunsDirectory(this.#runPathsDirectory, runSlug);
      try {
        mkdirSync(runPaths.runRootAbs);
        return runPaths;
      } catch (error) {
        if (!isFileSystemErrorWithCode(error, 'EEXIST')) {
          throw error;
        }
        if (input.requestedRunSlug !== undefined) {
          throw new Error(`Run directory already exists: ${runPaths.runRootAbs}`);
        }
        runSlug = generateExecutionReportDir(this.#cwd, input.task);
      }
    }
  }
}

function requireValidRunSlug(runSlug: string): string {
  if (!isValidReportDirName(runSlug)) {
    throw new Error(`Invalid reportDirName: ${runSlug}`);
  }
  return runSlug;
}

function isFileSystemErrorWithCode(
  error: unknown,
  code: string,
): error is NodeJS.ErrnoException {
  return error instanceof Error
    && 'code' in error
    && error.code === code;
}

function createWorkflowRunExecutionControl(
  abortController: AbortController,
): WorkflowRunExecutionControl {
  return Object.freeze({
    signal: abortController.signal,
    abort(reason?: unknown): void {
      abortController.abort(reason);
    },
  });
}

function assertRunPathsIdentity(
  actual: RunPaths,
  reserved: RunPaths,
): void {
  if (
    actual.slug !== reserved.slug
    || actual.runRootAbs !== reserved.runRootAbs
  ) {
    throw new Error(
      `Run metadata paths do not match reserved run "${reserved.slug}"`,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function combineErrors(
  primaryError: unknown,
  additionalErrors: readonly unknown[],
): unknown {
  if (additionalErrors.length === 0) {
    return primaryError;
  }
  return new AggregateError(
    [primaryError, ...additionalErrors],
    errorMessage(primaryError),
    { cause: primaryError },
  );
}
