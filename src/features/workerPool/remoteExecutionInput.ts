import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, lstatSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { z } from 'zod/v4';
import { buildRunPaths } from '../../core/workflow/run/run-paths.js';
import { RemoteInputManifestSchema, RemoteRunSlugSchema, type RemoteInputManifest } from '../../core/worker-pool/remoteExecutionProtocol.js';
import type { GlobalConfig, ProjectConfig } from '../../core/models/config-types.js';
import { loadGlobalConfig, loadWorkflowByIdentifier, resolveWorkflowConfigValue, getGlobalConfigDir, getProjectConfigDir } from '../../infra/config/index.js';
import { loadGlobalConfigTraceState } from '../../infra/config/global/globalConfigCore.js';
import { loadProjectConfig, loadProjectConfigTraceState } from '../../infra/config/project/projectConfig.js';
import { getGlobalTracedSchema, getProjectTracedSchema, type TracedOrigin } from '../../infra/config/traced/tracedConfigSchema.js';
import type { ConfigTrace } from '../../infra/config/traced/tracedConfigLoader.js';
import { withConfigSnapshot } from '../../infra/config/configSnapshot.js';
import { resolveInvocationRuntimeProviderFileWithOrigins, withTaskRuntimeAssignment } from '../../infra/config/runtime-provider/invocation.js';
import type { ResolvedRuntimeProviderFileWithOrigins } from '../../infra/config/runtime-provider/loader.js';
import { TaskExecutionConfigSchema, TaskExecutionConfigObjectSchema } from '../../infra/task/taskExecutionSchemas.js';
import type { TaskRecord } from '../../infra/task/schema.js';
import { resolveTaskContent } from '../../infra/task/mapper.js';
import { remoteExecutionDirectory } from '../../infra/task/remoteExecutionStore.js';
import { TaskClaimLockAcquisitionError } from '../../infra/task/taskLifecycleService.js';
import { PrivateFileLockAcquisitionError, PrivateFileLockTimeoutError } from '../../shared/utils/private-file-lock.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import {
  prepareWorkflowExecutionBundle, publishWorkflowExecutionBundle, loadWorkflowExecutionBundle,
  type PreparedWorkflowExecutionBundle,
} from '../tasks/execute/workflowExecutionBundle.js';
import { createWorkflowCallResolver, createWorkflowExecutionContext } from '../tasks/execute/workflowExecutionContext.js';
import { resolveTaskSpecForExecution, stageTaskSpecForExecution, type ResolvedTaskSpec } from '../tasks/execute/taskSpecContext.js';
import { portableRemoteConfiguration } from './remoteMcpConfiguration.js';
import { captureRemoteOpenCodeEnvironment, RemoteOpenCodeEnvironmentSchema } from './remoteExecutionEnvironment.js';
import { remoteCredentialConfigOverrides } from './remoteCredentials.js';

const origin = z.enum(['default', 'cli', 'env', 'local', 'global']);
const traceEntry = z.object({ origin, fileValue: z.unknown().optional(), fileOrigin: z.enum(['local', 'global']).optional() }).strict();
const traceSchema = z.record(z.string(), traceEntry);
type SerializedTrace = z.infer<typeof traceSchema>;
const objectSchema = z.record(z.string(), z.unknown());
export const RemoteExecutionInputSchema = z.object({ version: z.literal(1), runSlug: RemoteRunSlugSchema,
  resumeSource: z.object({ sourceRunSlug: z.string().optional(), resumeMode: z.enum(['requeue', 'retry', 'instruct']) }).optional(),
  task: z.string().min(1), taskConfig: TaskExecutionConfigSchema, hasTaskSpec: z.boolean(),
  project: objectSchema, global: objectSchema, projectTrace: traceSchema, globalTrace: traceSchema,
  openCode: RemoteOpenCodeEnvironmentSchema,
  runtime: z.object({ runtimeFile: z.unknown().optional(), profileOrigins: z.array(z.tuple([z.string(), z.enum(['global', 'project'])])),
    assignmentOrigins: z.object({ defaults: z.string().optional(), targets: z.string().optional() }).optional() }).strict(),
}).strict();
type RemoteExecutionInput = z.infer<typeof RemoteExecutionInputSchema>;

/**
 * A host-side transient failure (disk, inode, or permission) raised while the staging directory is
 * written. It keeps the task pending instead of recording a deterministic setup defect.
 */
export class RemotePreparationTransientError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RemotePreparationTransientError';
  }
}

/** Host errno values that clear on their own and must not fail a task as a setup defect. */
const TRANSIENT_ERRNO_CODES = new Set(['ENOSPC', 'EDQUOT', 'EMFILE', 'ENFILE', 'EIO', 'EAGAIN', 'EBUSY', 'EROFS']);
/** Staging-write errno values that become Class B, including permission errors inside the new staging directory. */
const STAGING_ERRNO_CODES = new Set([...TRANSIENT_ERRNO_CODES, 'EACCES', 'EPERM']);

export type RemotePreparationFailure = 'setup_failed' | 'transient_retry';

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') return code;
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined || cause === error ? undefined : errnoCode(cause);
}

/**
 * Classify a `prepareInput` failure (#238). Deterministic configuration, workflow, bundle, task
 * content, and manifest defects are `setup_failed`; transient host I/O and lock acquisition
 * failures (including errno errors from the read-only Phase 1) are `transient_retry`.
 */
export function classifyRemotePreparationError(error: unknown): RemotePreparationFailure {
  if (error instanceof RemotePreparationTransientError) return 'transient_retry';
  if (error instanceof TaskClaimLockAcquisitionError
    || error instanceof PrivateFileLockAcquisitionError
    || error instanceof PrivateFileLockTimeoutError) return 'transient_retry';
  const code = errnoCode(error);
  return code !== undefined && TRANSIENT_ERRNO_CODES.has(code) ? 'transient_retry' : 'setup_failed';
}

function serializeTrace(trace: ConfigTrace, keys: readonly string[]): SerializedTrace {
  return Object.fromEntries(keys.filter((key) => !/api_key|token|password|secret/i.test(key)).map((key) => [key, {
    origin: trace.getOrigin(key), fileValue: portableRemoteConfiguration(trace.getFileValue(key), key), fileOrigin: trace.getFileOrigin(key),
  }]));
}

function deserializeTrace(entries: SerializedTrace): ConfigTrace {
  return {
    getOrigin(path): TracedOrigin { return entries[path]?.origin ?? 'default'; },
    getFileValue(path): unknown { return entries[path]?.fileValue; },
    getFileOrigin(path) { return entries[path]?.fileOrigin; },
  };
}

export function withRemoteExecutionConfig<T>(input: RemoteExecutionInput, projectDir: string, cloneDir: string, action: () => T): T {
  // Only authentication comes from the worker. Execution configuration comes from the daemon.
  const worker = loadGlobalConfig();
  const credentials = Object.fromEntries(Object.entries(worker).filter(([key]) => /(?:ApiKey|Token)$/.test(key)));
  return withConfigSnapshot({ projectDir, additionalProjectDirs: [cloneDir], project: input.project as ProjectConfig,
    global: { ...input.global, ...credentials, ...remoteCredentialConfigOverrides(process.env) } as GlobalConfig,
    projectTrace: deserializeTrace(input.projectTrace), globalTrace: deserializeTrace(input.globalTrace) }, action);
}

export function remoteRuntimeConfiguration(input: RemoteExecutionInput): ResolvedRuntimeProviderFileWithOrigins {
  return { runtimeFile: input.runtime.runtimeFile as ResolvedRuntimeProviderFileWithOrigins['runtimeFile'],
    profileOrigins: new Map(input.runtime.profileOrigins), assignmentOrigins: input.runtime.assignmentOrigins };
}

interface RemoteExecutionValidationConfig {
  projectDir: string;
  project: ProjectConfig;
  global: GlobalConfig;
  projectTrace: ConfigTrace;
  globalTrace: ConfigTrace;
}

/** The read-only result of {@link validateRemoteExecutionInput}, reused by the staging phase. */
export interface ValidatedRemoteExecutionInput {
  readonly runSlug: string;
  readonly root: string;
  readonly paths: ReturnType<typeof buildRunPaths>;
  readonly input: RemoteExecutionInput;
  readonly config: RemoteExecutionValidationConfig;
  readonly workflow: PreparedWorkflowExecutionBundle;
  readonly taskSpec?: ResolvedTaskSpec;
}

/**
 * Validate everything `prepareRemoteExecutionInput` needs without writing to disk (#238).
 *
 * The daemon uses this both for Phase 1 and for the lock-side recheck of a setup failure: it must be
 * safe to call while holding the goal execution lock. Disk reads still count, so a transient read
 * errno (`EIO`, `EAGAIN`, ...) is preserved for `classifyRemotePreparationError`.
 */
export function validateRemoteExecutionInput(cwd: string, task: TaskRecord, executionId?: string): ValidatedRemoteExecutionInput {
  const runSlug = executionId === undefined ? `remote-recheck-${randomUUID()}` : `remote-${executionId}`;
  const root = executionId === undefined
    ? join(cwd, '.takt', 'remote-executions', 'recheck', 'input')
    : join(remoteExecutionDirectory(cwd, executionId), 'input');
  const paths = buildRunPaths(root, runSlug);
  const project = loadProjectConfig(cwd);
  const global = loadGlobalConfig();
  const config: RemoteExecutionValidationConfig = { projectDir: cwd, project, global,
    projectTrace: loadProjectConfigTraceState(cwd), globalTrace: loadGlobalConfigTraceState() };
  const runtime = withTaskRuntimeAssignment(task.runtime_assignment, () => resolveInvocationRuntimeProviderFileWithOrigins({ globalConfigDir: getGlobalConfigDir(), projectConfigDir: getProjectConfigDir(cwd) }));
  const portable = {
    project: portableRemoteConfiguration(project), global: portableRemoteConfiguration(global),
    projectTrace: serializeTrace(config.projectTrace, Object.keys(getProjectTracedSchema())),
    globalTrace: serializeTrace(config.globalTrace, Object.keys(getGlobalTracedSchema())),
    runtime: { runtimeFile: portableRemoteConfiguration(runtime.runtimeFile), profileOrigins: [...runtime.profileOrigins], assignmentOrigins: runtime.assignmentOrigins },
  };
  const taskConfig = TaskExecutionConfigSchema.parse(Object.fromEntries(Object.entries(task)
    .filter(([key]) => Object.hasOwn(TaskExecutionConfigObjectSchema.shape, key))));
  const workflow = task.workflow === undefined ? undefined : loadWorkflowByIdentifier(task.workflow, cwd, { lookupCwd: cwd });
  if (workflow === undefined || workflow === null) throw new Error('Remote task workflow is missing');
  const prepared = withConfigSnapshot(config, () => {
    const policy = resolveWorkflowConfigValue(cwd, 'workflowSystemCommands');
    const resolver = createWorkflowCallResolver(createWorkflowExecutionContext(workflow, cwd, undefined, policy));
    return prepareWorkflowExecutionBundle({ rootWorkflow: workflow, workflowCallResolver: resolver,
      projectCwd: cwd, lookupCwd: cwd, centralExecution: true });
  });
  let prompt = resolveTaskContent(cwd, task);
  let taskSpec: ResolvedTaskSpec | undefined;
  if (task.task_dir !== undefined) {
    taskSpec = resolveTaskSpecForExecution(cwd, root, task.task_dir, runSlug);
    prompt = taskSpec.taskPrompt;
  }
  const input = RemoteExecutionInputSchema.parse({ version: 1, runSlug, task: prompt, taskConfig,
    ...(task.resume_mode === undefined ? {} : { resumeSource: { sourceRunSlug: task.source_run_slug, resumeMode: task.resume_mode } }),
    hasTaskSpec: task.task_dir !== undefined,
    openCode: captureRemoteOpenCodeEnvironment(process.env),
    ...portable });
  return { runSlug, root, paths, input, config, workflow: prepared, ...(taskSpec === undefined ? {} : { taskSpec }) };
}

/**
 * Revalidate a setup failure while holding the goal execution lock (#238). A repaired workflow or
 * configuration keeps the task pending; only a deterministic defect becomes a recorded failure.
 */
export function recheckRemoteSetupFailure(cwd: string, task: TaskRecord): string | undefined {
  try {
    validateRemoteExecutionInput(cwd, task);
    return undefined;
  } catch (error) {
    if (classifyRemotePreparationError(error) === 'transient_retry') return undefined;
    return sanitizeSensitiveText(getErrorMessage(error));
  }
}

export function prepareRemoteExecutionInput(cwd: string, task: TaskRecord, executionId: string): void {
  const validated = validateRemoteExecutionInput(cwd, task, executionId);
  const { root, paths, input, config, workflow: prepared, taskSpec } = validated;
  try {
    withConfigSnapshot(config, () => {
      publishWorkflowExecutionBundle(paths, prepared);
      loadWorkflowExecutionBundle(paths);
    });
    if (taskSpec !== undefined) stageTaskSpecForExecution(taskSpec, paths);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(join(root, 'execution.json'), JSON.stringify(input), { mode: 0o600 });
    const files: RemoteInputManifest['files'] = [];
    const directories: string[] = [];
    const visit = (relative: string): void => {
      const path = join(root, relative);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        if (relative !== '') directories.push(relative);
        for (const name of readdirSync(path).sort()) visit(relative === '' ? name : `${relative}/${name}`);
      } else {
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Remote execution input must contain only regular files');
        files.push({ path: relative, size: stat.size, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') });
      }
    };
    visit('');
    const manifest = RemoteInputManifestSchema.parse({ version: 1, runSlug: validated.runSlug, directories, files });
    writeFileSync(join(dirname(root), 'input-manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
  } catch (error) {
    // Only the newly created staging directory for this execution is removed; the worker clone is untouched.
    rmSync(remoteExecutionDirectory(cwd, executionId), { recursive: true, force: true });
    const code = errnoCode(error);
    if (code !== undefined && STAGING_ERRNO_CODES.has(code)) {
      throw new RemotePreparationTransientError(getErrorMessage(error), { cause: error });
    }
    throw error;
  }
}
