import { join } from 'node:path';
import {
  getAllParallelSubSteps,
  type WorkflowConfig,
  type WorkflowRule,
  type WorkflowStep,
} from '../../../core/models/workflow-types.js';
import {
  getProjectConfigSnapshot,
  withConfigSnapshot,
  type ConfigSnapshot,
} from '../../../infra/config/configSnapshot.js';
import { invalidateGlobalConfigCache, loadGlobalConfig } from '../../../infra/config/global/globalConfig.js';
import { loadGlobalConfigTraceState } from '../../../infra/config/global/globalConfigCore.js';
import { readWorkspace, type Workspace } from '../../../infra/config/global/workspaceRegistry.js';
import { resolveWorkflowCallTarget } from '../../../infra/config/loaders/workflowCallResolver.js';
import { withWorkflowReadPort } from '../../../infra/config/loaders/workflowReadPort.js';
import { listWorkflows, loadWorkflowByIdentifier } from '../../../infra/config/loaders/workflowResolver.js';
import {
  getAttachedWorkflowTrustInfo,
  getWorkflowSourcePath,
} from '../../../infra/config/loaders/workflowSourceMetadata.js';
import { loadProjectConfig, loadProjectConfigTraceState } from '../../../infra/config/project/projectConfig.js';
import { resolveInvocationRuntimeProviderFileWithOrigins } from '../../../infra/config/runtime-provider/invocation.js';
import {
  resolveRuntimeProviderFileWithOrigins,
  RuntimeAssignmentSelectionError,
  type ResolvedRuntimeProviderFileWithOrigins,
} from '../../../infra/config/runtime-provider/loader.js';
import type { ManagerRuntimeAssignment } from '../../manager/runtimeAssignmentSelection.js';
import {
  APPROVAL_PURPOSE_GET,
  APPROVAL_PURPOSE_LIST,
  configTargetOf,
  ledgerTargetOf,
  requireApproval,
  workflowTargetOf,
  type Approved,
  type ConfigApprovalTarget,
  type WorkflowApprovalTarget,
} from './approval.js';
import {
  hasConfinedReadErrorCause,
  toPublicConfigError,
  toPublicRuntimeError,
  toPublicWorkflowError,
  workflowNotFoundError,
} from './publicDiagnostics.js';
import {
  createConfinedWorkflowScope,
  preValidateWorkflowIdentifier,
} from './workflowPolicy.js';

export type ApprovedWorkflowSource = 'project' | 'user' | 'repertoire' | 'builtin';

export type ApprovedWorkflowCallSummary =
  | {
      readonly name: string;
      readonly path: string;
      readonly getInput: {
        readonly cwd: string;
        readonly workflow: string;
        readonly callPath: readonly number[];
      };
    }
  | {
      readonly call: string;
      readonly error: string;
    };

type SystemWorkflowStep = Extract<WorkflowStep, { kind: 'system' }>;

export interface ApprovedWorkflowStepSummary {
  readonly name: string;
  readonly description?: string;
  readonly kind: NonNullable<WorkflowStep['kind']>;
  readonly wait?: SystemWorkflowStep['wait'];
  readonly system_inputs?: SystemWorkflowStep['systemInputs'];
  readonly effects?: SystemWorkflowStep['effects'];
  readonly rules?: readonly WorkflowRule[];
  readonly workflow_call?: ApprovedWorkflowCallSummary;
}

export interface ApprovedWorkflowReadResult {
  readonly name: string;
  readonly source: ApprovedWorkflowSource;
  readonly path: string;
  readonly description?: string;
  readonly initialStep: string;
  readonly steps: readonly ApprovedWorkflowStepSummary[];
}

export interface ApprovedWorkflowSummary {
  readonly name: string;
  readonly description?: string;
  readonly usageDescription?: string;
}

export type { ConfigApprovalTarget, WorkflowApprovalTarget };

function allSteps(steps: readonly WorkflowStep[]): WorkflowStep[] {
  return steps.flatMap((step) => [
    step,
    ...(step.parallel === undefined ? [] : allSteps(getAllParallelSubSteps(step.parallel))),
  ]);
}

function sourceOfWorkflow(workflow: WorkflowConfig): ApprovedWorkflowSource {
  const source = getAttachedWorkflowTrustInfo(workflow)?.source;
  if (source === 'project' || source === 'user' || source === 'repertoire' || source === 'builtin') {
    return source;
  }
  return 'project';
}

/**
 * 承認済みの対象だけを読む読み手。パスは受け取らず、承認に結び付いた対象の一冊だけを読む。
 * 照合は requireApproval が I/O の前に済ませる。
 */
export async function readLedger(target: Approved<'ledger'>): Promise<Workspace> {
  const entry = requireApproval(target, 'ledger', APPROVAL_PURPOSE_GET);
  const ledger = ledgerTargetOf(entry);
  const workspace = await readWorkspace(ledger.globalConfigDirectory, ledger.workspaceId);
  if (workspace === undefined) throw new Error(`Workspace does not exist: ${ledger.workspaceId}`);
  return workspace;
}

export function readApprovedConfigSnapshot(
  target: Approved<'config'>,
): ConfigSnapshot {
  try {
    const entry = requireApproval(target, 'config', APPROVAL_PURPOSE_GET);
    const cfgTarget = configTargetOf(entry);
    const scope = createConfinedWorkflowScope(cfgTarget);
    return withWorkflowReadPort(scope.port, () => {
      invalidateGlobalConfigCache();
      const project = loadProjectConfig(cfgTarget.cwd);
      const global = loadGlobalConfig();
      const projectTrace = loadProjectConfigTraceState(cfgTarget.cwd);
      const globalTrace = loadGlobalConfigTraceState();
      return {
        projectDir: cfgTarget.cwd,
        project,
        global,
        projectTrace,
        globalTrace,
      };
    });
  } catch (error) {
    throw toPublicConfigError(error);
  }
}

export function readApprovedWorkflowConfig(
  target: Approved<'workflow'>,
  configApproval: Approved<'config'>,
  input: {
    readonly identifier: string;
  },
): WorkflowConfig {
  try {
    const wfEntry = requireApproval(target, 'workflow', APPROVAL_PURPOSE_GET);
    const cfgEntry = requireApproval(configApproval, 'config', APPROVAL_PURPOSE_GET);
    const wfTarget = workflowTargetOf(wfEntry);
    configTargetOf(cfgEntry);

    preValidateWorkflowIdentifier(input.identifier, wfTarget);

    const existingSnapshot = getProjectConfigSnapshot(wfTarget.cwd);
    const snapshot = existingSnapshot ?? readApprovedConfigSnapshot(configApproval);
    const scope = createConfinedWorkflowScope(wfTarget);

    const runWithSnapshot = <T>(action: () => T): T => (
      existingSnapshot !== undefined ? action() : withConfigSnapshot(snapshot, action)
    );

    return runWithSnapshot(() => withWorkflowReadPort(scope.port, () => {
      const workflow = loadWorkflowByIdentifier(input.identifier, wfTarget.cwd);
      if (workflow === null) {
        throw workflowNotFoundError();
      }
      return workflow;
    }));
  } catch (error) {
    throw toPublicWorkflowError(error);
  }
}

export function readApprovedWorkflow(
  target: Approved<'workflow'>,
  configApproval: Approved<'config'>,
  input: {
    readonly identifier: string;
    readonly callPath?: readonly number[];
  },
): ApprovedWorkflowReadResult {
  try {
    const wfEntry = requireApproval(target, 'workflow', APPROVAL_PURPOSE_GET);
    const cfgEntry = requireApproval(configApproval, 'config', APPROVAL_PURPOSE_GET);
    const wfTarget = workflowTargetOf(wfEntry);
    configTargetOf(cfgEntry);

    // Pre-validate candidate scope BEFORE building ConfigSnapshot (0 FS I/O on outside path or config).
    preValidateWorkflowIdentifier(input.identifier, wfTarget);

    const existingSnapshot = getProjectConfigSnapshot(wfTarget.cwd);
    const snapshot = existingSnapshot ?? readApprovedConfigSnapshot(configApproval);
    const scope = createConfinedWorkflowScope(wfTarget);

    const runWithSnapshot = <T>(action: () => T): T => (
      existingSnapshot !== undefined ? action() : withConfigSnapshot(snapshot, action)
    );

    return runWithSnapshot(() => withWorkflowReadPort(scope.port, () => {
      let workflow = loadWorkflowByIdentifier(input.identifier, wfTarget.cwd);
      if (workflow === null) {
        throw workflowNotFoundError();
      }
      const callPath = input.callPath ?? [];
      for (const index of callPath) {
        const step = allSteps(workflow.steps)[index];
        if (step?.kind !== 'workflow_call') {
          throw workflowNotFoundError();
        }
        const child = resolveWorkflowCallTarget(workflow, step, wfTarget.cwd);
        if (child === null) {
          throw workflowNotFoundError();
        }
        workflow = child;
      }

      const source = sourceOfWorkflow(workflow);
      const rawPath = getWorkflowSourcePath(workflow) ?? '';
      const publicPath = scope.formatPublicWorkflowPath(rawPath, source);
      const flatSteps = allSteps(workflow.steps);

      const steps: ApprovedWorkflowStepSummary[] = flatSteps.map((step, index) => {
        const base: ApprovedWorkflowStepSummary = {
          name: step.name,
          ...(step.description === undefined ? {} : { description: step.description }),
          kind: step.kind ?? 'agent',
          ...(step.kind === 'system'
            ? { wait: step.wait, system_inputs: step.systemInputs, effects: step.effects }
            : {}),
          ...(step.rules === undefined ? {} : { rules: step.rules }),
        };
        if (step.kind !== 'workflow_call') {
          return base;
        }
        let workflowCall: ApprovedWorkflowCallSummary;
        try {
          const child = resolveWorkflowCallTarget(workflow!, step, wfTarget.cwd);
          if (child === null) {
            throw workflowNotFoundError();
          }
          const childSource = sourceOfWorkflow(child);
          const childPath = scope.formatPublicWorkflowPath(getWorkflowSourcePath(child) ?? '', childSource);
          workflowCall = {
            name: child.name,
            path: childPath,
            getInput: {
              cwd: wfTarget.cwd,
              workflow: input.identifier,
              callPath: [...callPath, index],
            },
          };
        } catch (callError) {
          workflowCall = {
            call: step.call,
            error: toPublicWorkflowError(callError).message,
          };
        }
        return { ...base, workflow_call: workflowCall };
      });

      return {
        name: workflow.name,
        source,
        path: publicPath,
        ...(workflow.description === undefined ? {} : { description: workflow.description }),
        initialStep: workflow.initialStep,
        steps,
      };
    }));
  } catch (error) {
    throw toPublicWorkflowError(error);
  }
}

export function listApprovedWorkflows(
  target: Approved<'workflow'>,
  configApproval: Approved<'config'>,
  input: {
    readonly configuredNames?: readonly { readonly name: string; readonly usageDescription?: string }[];
  },
): readonly ApprovedWorkflowSummary[] {
  try {
    const wfEntry = requireApproval(target, 'workflow', APPROVAL_PURPOSE_LIST);
    const cfgEntry = requireApproval(configApproval, 'config', APPROVAL_PURPOSE_GET);
    const wfTarget = workflowTargetOf(wfEntry);
    configTargetOf(cfgEntry);

    if (input.configuredNames !== undefined) {
      for (const entry of input.configuredNames) {
        preValidateWorkflowIdentifier(entry.name, wfTarget);
      }
    }

    const existingSnapshot = getProjectConfigSnapshot(wfTarget.cwd);
    const snapshot = existingSnapshot ?? readApprovedConfigSnapshot(configApproval);
    const scope = createConfinedWorkflowScope(wfTarget);

    const runWithSnapshot = <T>(action: () => T): T => (
      existingSnapshot !== undefined ? action() : withConfigSnapshot(snapshot, action)
    );

    return runWithSnapshot(() => withWorkflowReadPort(scope.port, () => {
      if (input.configuredNames !== undefined) {
        const summaries: ApprovedWorkflowSummary[] = [];
        for (const entry of input.configuredNames) {
          const workflow = loadWorkflowByIdentifier(entry.name, wfTarget.cwd);
          if (workflow !== null) {
            summaries.push({
              name: entry.name,
              ...(workflow.description === undefined ? {} : { description: workflow.description }),
              ...(entry.usageDescription === undefined ? {} : { usageDescription: entry.usageDescription }),
            });
          }
        }
        return summaries;
      }

      return listWorkflows(wfTarget.cwd).map((name) => {
        const workflow = loadWorkflowByIdentifier(name, wfTarget.cwd);
        if (workflow === null) {
          throw workflowNotFoundError();
        }
        return {
          name,
          ...(workflow.description === undefined ? {} : { description: workflow.description }),
        };
      });
    }));
  } catch (error) {
    throw toPublicWorkflowError(error);
  }
}

export function readApprovedRuntimeAssignments(
  target: Approved<'config'>,
  input: {
    readonly configuredNames: readonly { readonly name: string; readonly usageDescription?: string }[];
  },
): readonly ManagerRuntimeAssignment[] {
  try {
    const cfgEntry = requireApproval(target, 'config', APPROVAL_PURPOSE_LIST);
    const cfgTarget = configTargetOf(cfgEntry);
    if (input.configuredNames.length === 0) {
      return [];
    }

    const scope = createConfinedWorkflowScope(cfgTarget);
    return withWorkflowReadPort(scope.port, () => {
      const paths = {
        globalConfigDir: cfgTarget.globalConfigDirectory,
        projectConfigDir: join(cfgTarget.cwd, '.takt'),
      };
      let resolved: ResolvedRuntimeProviderFileWithOrigins;
      try {
        resolved = resolveInvocationRuntimeProviderFileWithOrigins(paths);
      } catch (error) {
        if (!(error instanceof RuntimeAssignmentSelectionError)) {
          throw error;
        }
        resolved = resolveRuntimeProviderFileWithOrigins(paths);
      }
      const defined = resolved.runtimeFile?.provider?.assignments ?? {};
      const assignments: ManagerRuntimeAssignment[] = [];
      for (const entry of input.configuredNames) {
        if (Object.hasOwn(defined, entry.name)) {
          assignments.push({
            name: entry.name,
            ...(entry.usageDescription === undefined ? {} : { usageDescription: entry.usageDescription }),
          });
        }
      }
      return assignments;
    });
  } catch (error) {
    throw toPublicRuntimeError(error);
  }
}

export async function withApprovedConfigReadPort<T>(
  target: Approved<'config'>,
  action: () => Promise<T> | T,
): Promise<T> {
  let scope: ReturnType<typeof createConfinedWorkflowScope>;
  try {
    const entry = requireApproval(target, 'config', APPROVAL_PURPOSE_GET);
    const cfgTarget = configTargetOf(entry);
    scope = createConfinedWorkflowScope(cfgTarget);
  } catch (error) {
    throw toPublicConfigError(error);
  }
  try {
    return await withWorkflowReadPort(scope.port, action);
  } catch (error) {
    if (hasConfinedReadErrorCause(error)) {
      throw toPublicConfigError(error);
    }
    throw error;
  }
}
