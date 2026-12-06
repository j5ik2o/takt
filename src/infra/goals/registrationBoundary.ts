import { createHash } from 'node:crypto';
import { conversationId } from '../conversations/identity.js';
import { canonicalRepositoryLockId, withRepositoryAssignmentLocks } from '../conversations/assignmentLock.js';
import { withManagerLifecycleLock } from '../conversations/managerLifecycleLock.js';
import { findWorkspaceForRepository } from '../config/global/workspaceRegistry.js';
import { registerProject } from '../config/global/projectRegistry.js';
import { getGlobalConfigDir } from '../config/paths.js';
import { DirectorManagerStateStore } from '../director/managerState.js';
import { FileEventStore } from '../daemon/eventStore.js';
import { TaskRunner } from '../task/runner.js';
import { readManagerEvents, saveManagerEvent } from './events.js';
import { createGoalBranch, prepareGoalBranch, removeGoalBranch } from './git.js';
import { goalGitText } from './git-command.js';
import { GoalSchema, type Goal } from './schema.js';
import { GoalStore } from './store.js';
import {
  GoalRegistrationRecoveryError, initialRegistrationVerification, needsRegistrationReverification,
  verifyGoalSpecificationsForRegistration,
} from './registrationVerification.js';
import {
  assertMatchingReservation, hasGoalRegistrationBranch, reservedGoalInputSchema,
  type ParsedReservedGoalInput, type ReservedGoalInput,
} from './registrationService.js';
import { appendGoalWorkLog } from './workLog.js';
import { initialQuestionRoute } from './question-routing.js';

declare const PREPARED_GOAL_REGISTRATION_BRAND: unique symbol;

export type GoalRegistrationMode = 'create' | 'reserved' | 'reverify';

export interface PreparedGitSnapshot {
  /** Goal branch name reserved for this registration (no git update-ref yet). */
  readonly branch: string;
  readonly startBranch: string;
  /** Exact ref the start commit was resolved from at preparation time. */
  readonly startRef: string;
  /** Resolved startRef^{commit} at preparation time. */
  readonly startCommit: string;
  readonly integrationBranch: string;
  /** refs/heads/<integrationBranch> when a configured integration branch exists. */
  readonly integrationRef?: string;
  readonly integrationCommit?: string;
}

export interface PreparedVerificationSnapshot {
  readonly state: Goal['registrationVerification'];
  readonly summary?: string;
  /** SHA-256 of the normalized specifications JSON for change detection. */
  readonly specificationsDigest?: string;
}

export interface PreparedGoalRegistration {
  readonly [PREPARED_GOAL_REGISTRATION_BRAND]: true;
  readonly canonicalRepositoryDirectory: string;
  readonly goalId: string;
  readonly action: 'create' | 'reverify' | 'idempotent_existing';
  readonly input: ParsedReservedGoalInput;
  readonly verification: PreparedVerificationSnapshot;
  readonly gitSnapshot?: PreparedGitSnapshot;
}

export type GoalRegistrationConflictReason =
  | 'assignment_changed'
  | 'manager_fired'
  | 'stale_approval_revision'
  | 'ref_changed';

export class GoalRegistrationConflictError extends Error {
  readonly code = 'registration_conflict';
  constructor(readonly reason: GoalRegistrationConflictReason, message?: string) {
    super(message ?? reason);
    this.name = 'GoalRegistrationConflictError';
  }
}

export type GoalRegistrationCommitContext =
  | {
      readonly kind: 'conversation_manager';
      readonly configDirectory: string;
      readonly expectedManagerId: string;
      readonly expectedApprovalRevision: number;
      readonly assertReservationCurrent: () => void;
    }
  | {
      readonly kind: 'conversation_director';
      readonly configDirectory: string;
      readonly expectedManagerId: string;
      readonly expectedApprovalRevision: number;
      readonly assertReservationCurrent: () => void;
    }
  | {
      readonly kind: 'direct_mcp';
      readonly configDirectory: string;
      readonly expectedManagerId?: string;
    }
  | {
      /** A director proposal handed to its manager; serialized by the operation lock and its saved progress. */
      readonly kind: 'director_registration';
      readonly configDirectory: string;
      readonly expectedManagerId: string;
    };

export interface RegisterGoalAtBoundaryRequest {
  readonly mode: GoalRegistrationMode;
  readonly input: ReservedGoalInput;
  readonly commit: GoalRegistrationCommitContext;
  readonly signal: AbortSignal;
}

/**
 * Single production entry point: prepares outside every lifecycle lock, then
 * commits under L_mgr(repo) -> L_assign(repo), the rank order of src/infra/locks/keys.ts.
 */
export async function registerGoalAtBoundary(request: RegisterGoalAtBoundaryRequest): Promise<Goal> {
  const prepared = await prepareGoalRegistration(request.mode, request.input, request.signal);
  return commitGoalRegistration(prepared, request.commit, request.signal);
}

/**
 * Phase one (no lifecycle locks). Runs schema validation, existing-goal
 * detection, formal verification and Git preparation/fetch.
 */
export async function prepareGoalRegistration(
  mode: GoalRegistrationMode,
  input: ReservedGoalInput,
  signal: AbortSignal,
): Promise<PreparedGoalRegistration> {
  signal.throwIfAborted();
  const parsed = reservedGoalInputSchema.parse(input);
  const { repository: canonicalRepositoryDirectory } = await canonicalRepositoryLockId(parsed.cwd);
  signal.throwIfAborted();
  const store = new GoalStore(canonicalRepositoryDirectory);
  const existing = store.find(parsed.id);

  if (mode === 'create') {
    if (existing !== undefined) throw new Error(`Goal already exists: ${parsed.id}`);
    return prepareCreation(parsed, canonicalRepositoryDirectory, signal);
  }

  if (existing !== undefined) {
    assertMatchingReservation(existing, parsed);
    await assertRegistrationReceipt(canonicalRepositoryDirectory, existing);
    if (!needsRegistrationReverification(existing)) {
      return prepared({
        canonicalRepositoryDirectory, goalId: parsed.id, action: 'idempotent_existing', input: parsed,
        verification: { state: existing.registrationVerification },
      });
    }
    if (mode !== 'reverify') throw new GoalRegistrationRecoveryError('Reserved goal verification has not passed');
    return prepareReverification(parsed, canonicalRepositoryDirectory, existing, signal);
  }

  if (mode === 'reverify') throw new GoalRegistrationRecoveryError('Reserved goal does not exist, so there is nothing to verify again');
  if (await hasGoalRegistrationBranch(canonicalRepositoryDirectory, parsed.id, signal)) {
    throw new GoalRegistrationRecoveryError('A branch for this reservation requires explicit reconciliation');
  }
  return prepareCreation(parsed, canonicalRepositoryDirectory, signal);
}

async function prepareCreation(
  input: ParsedReservedGoalInput,
  canonicalRepositoryDirectory: string,
  signal: AbortSignal,
): Promise<PreparedGoalRegistration> {
  const registrationVerification = initialRegistrationVerification(canonicalRepositoryDirectory, input.specifications);
  let summary: string | undefined;
  if (registrationVerification?.status === 'pending') {
    summary = await verifyGoalSpecificationsForRegistration(canonicalRepositoryDirectory, input.specifications, signal);
  }
  signal.throwIfAborted();
  const preparedBranch = await prepareGoalBranch(
    canonicalRepositoryDirectory, input.id, input.startBranch, input.integrationBranch, signal,
  );
  signal.throwIfAborted();
  if (preparedBranch.startRef === undefined || preparedBranch.startCommit === undefined) {
    throw new GoalRegistrationRecoveryError('Goal branch preparation did not resolve a start ref');
  }
  return prepared({
    canonicalRepositoryDirectory, goalId: input.id, action: 'create', input,
    verification: {
      state: registrationVerification,
      ...(summary === undefined ? {} : { summary }),
    },
    gitSnapshot: {
      branch: preparedBranch.branch,
      startBranch: preparedBranch.startBranch,
      startRef: preparedBranch.startRef,
      startCommit: preparedBranch.startCommit,
      integrationBranch: preparedBranch.integrationBranch,
      ...(preparedBranch.integrationRef === undefined ? {} : { integrationRef: preparedBranch.integrationRef }),
      ...(preparedBranch.integrationCommit === undefined ? {} : { integrationCommit: preparedBranch.integrationCommit }),
    },
  });
}

async function prepareReverification(
  input: ParsedReservedGoalInput,
  canonicalRepositoryDirectory: string,
  existing: Goal,
  signal: AbortSignal,
): Promise<PreparedGoalRegistration> {
  const registrationVerification = initialRegistrationVerification(canonicalRepositoryDirectory, existing.specifications);
  let summary: string | undefined;
  if (registrationVerification?.status === 'pending') {
    summary = await verifyGoalSpecificationsForRegistration(canonicalRepositoryDirectory, existing.specifications, signal);
  }
  signal.throwIfAborted();
  return prepared({
    canonicalRepositoryDirectory, goalId: input.id, action: 'reverify', input,
    verification: {
      state: registrationVerification,
      ...(summary === undefined ? {} : { summary }),
      ...(input.specifications === undefined ? {} : { specificationsDigest: specificationsDigest(input.specifications) }),
    },
  });
}

function prepared(value: Omit<PreparedGoalRegistration, typeof PREPARED_GOAL_REGISTRATION_BRAND>): PreparedGoalRegistration {
  return value as PreparedGoalRegistration;
}

function specificationsDigest(specifications: NonNullable<Goal['specifications']>): string {
  return createHash('sha256').update(JSON.stringify(specifications), 'utf8').digest('hex');
}

/** Phase two: commit under L_mgr(repo) -> L_assign(repo). */
export async function commitGoalRegistration(
  preparedGoal: PreparedGoalRegistration,
  context: GoalRegistrationCommitContext,
  signal: AbortSignal,
): Promise<Goal> {
  signal.throwIfAborted();
  const repositoryManagerId = conversationId({ kind: 'repository', repositoryDirectory: preparedGoal.canonicalRepositoryDirectory });
  return withManagerLifecycleLock(context.configDirectory, repositoryManagerId, signal, () =>
    commitUnderAssignmentLock(preparedGoal, context, signal));
}

/**
 * Phase two for a caller that already holds L_mgr(repo) of the prepared repository: takes only
 * L_assign(repo). Taking L_mgr(repo) again here would wait on the caller's own lock.
 */
export async function commitGoalRegistrationUnderLifecycleLock(
  preparedGoal: PreparedGoalRegistration,
  context: GoalRegistrationCommitContext,
  signal: AbortSignal,
): Promise<Goal> {
  signal.throwIfAborted();
  return commitUnderAssignmentLock(preparedGoal, context, signal);
}

function commitUnderAssignmentLock(
  preparedGoal: PreparedGoalRegistration,
  context: GoalRegistrationCommitContext,
  signal: AbortSignal,
): Promise<Goal> {
  const repositoryDirectory = preparedGoal.canonicalRepositoryDirectory;
  const repositoryManagerId = conversationId({ kind: 'repository', repositoryDirectory });
  return withRepositoryAssignmentLocks(context.configDirectory, [repositoryDirectory], signal, async () => {
    await assertCurrentManager(preparedGoal, context, repositoryManagerId);
    if (preparedGoal.action === 'idempotent_existing') return commitExisting(preparedGoal);
    if (preparedGoal.action === 'reverify') return commitReverification(preparedGoal);
    return commitCreation(preparedGoal, signal);
  });
}

async function assertCurrentManager(
  preparedGoal: PreparedGoalRegistration,
  context: GoalRegistrationCommitContext,
  repositoryManagerId: string,
): Promise<void> {
  const workspace = await findWorkspaceForRepository(context.configDirectory, preparedGoal.canonicalRepositoryDirectory);
  const currentManagerId = workspace === undefined ? repositoryManagerId
    : conversationId({ kind: 'workspace', workspaceId: workspace.id });
  if (context.expectedManagerId !== undefined && currentManagerId !== context.expectedManagerId) {
    throw new GoalRegistrationConflictError('assignment_changed',
      `Repository manager changed from ${context.expectedManagerId} to ${currentManagerId}`);
  }
  if (await new DirectorManagerStateStore(context.configDirectory).isFired(currentManagerId)) {
    throw new GoalRegistrationConflictError('manager_fired', `Manager ${currentManagerId} has been fired`);
  }
  if (context.kind === 'conversation_manager' || context.kind === 'conversation_director') context.assertReservationCurrent();
}

async function assertRefFresh(
  repositoryDirectory: string,
  snapshot: PreparedGitSnapshot,
  signal: AbortSignal,
): Promise<void> {
  const check = async (ref: string, expected: string): Promise<void> => {
    let actual: string;
    try {
      actual = await goalGitText(repositoryDirectory, ['rev-parse', '--verify', `${ref}^{commit}`], signal);
    } catch (error) {
      signal.throwIfAborted();
      throw new GoalRegistrationConflictError('ref_changed', `Prepared ref ${ref} is no longer resolvable: ${String(error)}`);
    }
    if (actual.trim() !== expected) {
      throw new GoalRegistrationConflictError('ref_changed', `Prepared ref ${ref} moved from ${expected} to ${actual.trim()}`);
    }
  };
  await check(snapshot.startRef, snapshot.startCommit);
  if (snapshot.integrationRef !== undefined && snapshot.integrationCommit !== undefined) {
    await check(snapshot.integrationRef, snapshot.integrationCommit);
  }
}

async function commitCreation(preparedGoal: PreparedGoalRegistration, signal: AbortSignal): Promise<Goal> {
  const snapshot = preparedGoal.gitSnapshot;
  if (snapshot === undefined) throw new GoalRegistrationRecoveryError('Prepared creation is missing its Git snapshot');
  const repositoryDirectory = preparedGoal.canonicalRepositoryDirectory;
  await assertRefFresh(repositoryDirectory, snapshot, signal);
  const store = new GoalStore(repositoryDirectory);
  if (store.find(preparedGoal.goalId) !== undefined) {
    throw new GoalRegistrationRecoveryError('Goal already exists and cannot be created again');
  }
  if (await hasGoalRegistrationBranch(repositoryDirectory, preparedGoal.goalId, signal)) {
    throw new GoalRegistrationRecoveryError('A branch for this reservation requires explicit reconciliation');
  }
  await registerProject({
    globalConfigDirectory: getGlobalConfigDir(), projectDirectory: repositoryDirectory,
    command: 'manager', managerUsed: true,
  });
  signal.throwIfAborted();
  const goal = buildGoal(preparedGoal.input, snapshot, preparedGoal.verification);
  createGoalBranch(repositoryDirectory, snapshot.branch, snapshot.startCommit);
  try { await store.create(goal); }
  catch (error) {
    removeGoalBranch(repositoryDirectory, snapshot.branch, snapshot.startCommit);
    throw error;
  }
  saveManagerEvent(repositoryDirectory, { kind: 'registered', goalId: goal.id });
  return goal;
}

function buildGoal(input: ParsedReservedGoalInput, snapshot: PreparedGitSnapshot, verification: PreparedVerificationSnapshot): Goal {
  let goal = GoalSchema.parse({
    ...(input.creationOrigin === 'director' ? { directorProposal: input.directorProposal } : {}),
    creationOrigin: input.creationOrigin, questionRoute: initialQuestionRoute(input.creationOrigin),
    id: input.id, createdAt: new Date().toISOString(), objective: input.objective, outOfScope: input.outOfScope,
    acceptanceCriteria: input.acceptanceCriteria, constraints: input.constraints,
    ...(input.specifications === undefined ? {} : { specifications: input.specifications }),
    ...(verification.state === undefined ? {} : { registrationVerification: verification.state }),
    workLog: [], mode: 'local', status: 'created', executionStatus: 'active',
    acceptanceCriteriaVersion: 1,
    branch: snapshot.branch, startBranch: snapshot.startBranch, integrationBranch: snapshot.integrationBranch,
  });
  if (verification.summary !== undefined) {
    const withVerification = appendGoalWorkLog(goal, { summary: verification.summary });
    goal = GoalSchema.parse({
      ...withVerification,
      registrationVerification: { status: 'completed', verdict: 'passed', workLogId: withVerification.workLog.at(-1)!.id },
    });
  }
  return goal;
}

async function commitExisting(preparedGoal: PreparedGoalRegistration): Promise<Goal> {
  const store = new GoalStore(preparedGoal.canonicalRepositoryDirectory);
  const existing = store.find(preparedGoal.goalId);
  if (existing === undefined) throw new GoalRegistrationRecoveryError('Reserved goal no longer exists');
  assertMatchingReservation(existing, preparedGoal.input);
  await assertRegistrationReceipt(preparedGoal.canonicalRepositoryDirectory, existing);
  const latest = store.find(preparedGoal.goalId);
  if (latest === undefined) throw new GoalRegistrationRecoveryError('Reserved goal no longer exists');
  assertMatchingReservation(latest, preparedGoal.input);
  return latest;
}

async function assertRegistrationReceipt(repositoryDirectory: string, goal: Goal): Promise<void> {
  if (readManagerEvents(repositoryDirectory).some(({ event }) => event.goalId === goal.id && event.kind === 'registered')) return;
  if (goal.workLog.length > 0 || goal.status !== 'created') return;
  if (new TaskRunner(repositoryDirectory).listTaskStateItems().some((task) => task.goalId === goal.id)) return;
  if (await new FileEventStore(getGlobalConfigDir()).hasGoalRegistration(repositoryDirectory, goal.id)) return;
  throw new GoalRegistrationRecoveryError('Goal exists, but registration event delivery cannot be confirmed');
}

async function commitReverification(preparedGoal: PreparedGoalRegistration): Promise<Goal> {
  const { input, verification } = preparedGoal;
  const expectedDigest = verification.specificationsDigest;
  const summary = verification.summary;
  return new GoalStore(preparedGoal.canonicalRepositoryDirectory).update(input.id, (current) => {
    if (expectedDigest !== undefined
      && (current.specifications === undefined || specificationsDigest(current.specifications) !== expectedDigest)) {
      throw new GoalRegistrationRecoveryError('Goal specifications changed while they were verified');
    }
    if (!needsRegistrationReverification(current)) return current;
    if (summary === undefined) {
      return { ...current, registrationVerification: { status: 'not_required' } };
    }
    const withLog = appendGoalWorkLog(current, { summary });
    return {
      ...withLog,
      registrationVerification: { status: 'completed', verdict: 'passed', workLogId: withLog.workLog.at(-1)!.id },
    };
  });
}
