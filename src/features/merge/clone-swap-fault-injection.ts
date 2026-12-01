/**
 * #294: the entry contract a fault-injection call drives against the product. This module only
 * re-exports; each function below is the same one the CLI, the queue and the manager use, so a
 * fault injected here reaches the product code and not a stand-in.
 *
 * The product's own points a test may drive:
 *
 * - `acquireCloneGateForPath` / `withCloneGate` — the clone gate: a second holder is refused, a
 *   re-entry needs the same key and token, and only the outermost call releases the file.
 * - `acquireSavedPrMergeCloneGate` — the gate of one saved PR merge task, with the read-only swap
 *   record and journal checks that keep the caller out before any state change.
 * - `prMergeCloneHoldReason` / `readOpenSwapJournal` — the search for replacement evidence that
 *   must run before any prepared/cwd decision.
 * - `isQuietManagedClonePath` / `quietCloneGateKey` — the managed clone boundary the gate and the
 *   claim agree on, read without touching the project config.
 * - `PR_MERGE_CLONE_BACKUP_REMOVAL_ENABLED` — false until the product's fault-injection suite
 *   proves every interruption point; the old backup is never removed while it is false.
 *
 * The task store record of a swap is written by
 * `TaskRunner.recordPrMergeClonePreparedForOperation`, which saves `merge_clone_prepared` and
 * `merge_clone_prepared_operation_id` in one update and reads the same record back.
 */
export {
  acquireCloneGateForPath, withCloneGate, describeGateKey, resolveCloneGateKey, savedPrMergeCloneName,
  tryAcquireCloneGateFile, outsideManagedCloneBoundary, PrMergeCloneGateTimeoutError, CloneGateOrderError,
  type CloneGateKey, type CloneGateLease,
} from './clone-swap-gate.js';
export {
  findOpenJournal, sameEvidence, unmatchedOldTags, protectedRefNames, evidenceArguments,
  PR_MERGE_CLONE_BACKUP_REMOVAL_ENABLED, type CloneSwapEvidence, type CloneSwapJournalRecord,
  type CloneSwapRecovery, type CloneSwapStage,
} from './pr-merge-clone-swap.js';
export {
  acquireSavedPrMergeCloneGate, isSavedSwapRecordConsistent, prMergeCloneHoldReason, savedClonePrecheck,
  isSavedPrMergeTaskState,
} from '../tasks/execute/prMergeCloneClaimGate.js';
export {
  isQuietManagedClonePath, quietCloneGateKey, readOpenSwapJournal,
} from '../tasks/execute/prMergeCloneQuietCheck.js';
export type CloneSwapPreparedWrite = (
  operationId: string,
) => { readonly prepared: boolean; readonly operationId: string | undefined };
