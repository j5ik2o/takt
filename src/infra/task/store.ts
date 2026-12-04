import { lstatSync, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { stringify as stringifyYaml } from 'yaml';
import { parseYaml } from '../../shared/utils/yaml.js';
import { isRecordedProcessAlive, withFileLock, type FileLockAcquisitionErrorHandler } from '../fs/file-lock.js';
import { TasksFileSchema, serializeTasksFileData, type TasksFileData } from './schema.js';
import { normalizePersistedTasksFile } from './taskConfigSerialization.js';
import { createLogger } from '../../shared/utils/index.js';
import {
  ensurePrivateDirectory,
  readPrivateFileState,
  writePrivateFileWithMode,
} from '../../shared/utils/private-file.js';
import { UnsafePrivateArtifactPathError } from '../../shared/utils/private-path-identity.js';

const log = createLogger('task-store');

const MAX_TASK_STORE_CACHE_ENTRIES = 64;
const TASK_STORE_CACHE_TTL_MS = 5 * 60_000;

interface TaskStoreCacheEntry {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly cachedAt: number;
  readonly data: Readonly<TasksFileData>;
}

const taskStoreCache = new Map<string, TaskStoreCacheEntry>();
const EMPTY_TASKS_FROZEN: Readonly<TasksFileData> = deepFreeze({ tasks: [] });

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return value;
}

function lstatBigIntOrUndefined(filePath: string): BigIntStats | undefined {
  try {
    return lstatSync(filePath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw error;
  }
}

function sameBigIntFileVersion(entry: TaskStoreCacheEntry, stat: BigIntStats): boolean {
  return entry.dev === stat.dev
    && entry.ino === stat.ino
    && entry.size === stat.size
    && entry.mtimeNs === stat.mtimeNs
    && entry.ctimeNs === stat.ctimeNs;
}

function sameBigIntStats(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function setTaskStoreCacheEntry(filePath: string, entry: TaskStoreCacheEntry): void {
  if (taskStoreCache.has(filePath)) {
    taskStoreCache.delete(filePath);
  } else if (taskStoreCache.size >= MAX_TASK_STORE_CACHE_ENTRIES) {
    const oldest = taskStoreCache.keys().next().value;
    if (oldest !== undefined) taskStoreCache.delete(oldest);
  }
  taskStoreCache.set(filePath, entry);
}

export function clearTaskStoreCache(): void {
  taskStoreCache.clear();
}

export class TaskStore {
  private readonly tasksFile: string;
  private readonly lockFile: string;
  private readonly taktDir: string;
  private locked = false;

  constructor(private readonly projectDir: string, private readonly onAcquisitionError?: FileLockAcquisitionErrorHandler) {
    this.taktDir = path.join(projectDir, '.takt');
    this.tasksFile = path.join(this.taktDir, 'tasks.yaml');
    this.lockFile = `${this.tasksFile}.lock`;
  }

  getTasksFilePath(): string {
    return this.tasksFile;
  }

  ensureDirs(): void {
    ensurePrivateDirectory(this.taktDir);
  }

  read(): TasksFileData {
    return this.withLock(() => structuredClone(this.readCachedFrozen()) as TasksFileData);
  }

  readReadOnly(): Readonly<TasksFileData> {
    return this.withLock(() => this.readCachedFrozen());
  }

  update(
    mutator: (current: TasksFileData) => TasksFileData | undefined,
    options?: { deletionId?: string; onAcquisitionError?: FileLockAcquisitionErrorHandler; onWritten?: () => void },
  ): TasksFileData {
    return this.withLock(() => {
      const current = this.clearStaleDeletions(this.readUnsafe());
      const mutation = mutator(current);
      if (mutation === undefined) return current;
      const updated = TasksFileSchema.parse(mutation);
      this.assertDeletionsUnchanged(current, updated, options?.deletionId);
      this.writeUnsafe(updated);
      options?.onWritten?.();
      return updated;
    }, options?.onAcquisitionError);
  }

  private clearStaleDeletions(state: TasksFileData): TasksFileData {
    let changed = false;
    const tasks = state.tasks.map((task) => {
      const deletion = task.deletion;
      if (!deletion || isRecordedProcessAlive(
        deletion.owner_pid,
        deletion.owner_start_time === undefined ? undefined : { startTime: deletion.owner_start_time },
      )) {
        return task;
      }

      changed = true;
      const restored = { ...task };
      delete restored.deletion;
      return restored;
    });
    return changed ? { tasks } : state;
  }

  private assertDeletionsUnchanged(
    current: TasksFileData,
    updated: TasksFileData,
    deletionId: string | undefined,
  ): void {
    const deletionIds = new Set(current.tasks
      .map((task) => task.deletion?.id)
      .filter((id): id is string => id !== undefined && id !== deletionId));

    for (const id of deletionIds) {
      const currentTasks = current.tasks.filter((task) => task.deletion?.id === id);
      const updatedTasks = updated.tasks.filter((task) => task.deletion?.id === id);
      if (!isDeepStrictEqual(currentTasks, updatedTasks)) {
        throw new Error('Cannot update a task while its deletion is in progress.');
      }
    }
  }

  private readCachedFrozen(): Readonly<TasksFileData> {
    this.ensureDirs();

    const absolute = path.resolve(this.tasksFile);
    const statBefore = lstatBigIntOrUndefined(absolute);
    if (statBefore === undefined) {
      taskStoreCache.delete(absolute);
      return EMPTY_TASKS_FROZEN;
    }
    if (!statBefore.isFile()) {
      taskStoreCache.delete(absolute);
      throw new UnsafePrivateArtifactPathError(`Private artifact path is not a regular file: ${absolute}`);
    }

    const now = Date.now();
    const cached = taskStoreCache.get(absolute);
    if (cached !== undefined) {
      if (now - cached.cachedAt <= TASK_STORE_CACHE_TTL_MS && sameBigIntFileVersion(cached, statBefore)) {
        taskStoreCache.delete(absolute);
        taskStoreCache.set(absolute, cached);
        return cached.data;
      }
      taskStoreCache.delete(absolute);
    }

    const data = this.readUnsafe();
    const frozen = deepFreeze(data);
    const statAfter = lstatBigIntOrUndefined(absolute);
    if (statAfter !== undefined && statAfter.isFile() && sameBigIntStats(statBefore, statAfter)) {
      setTaskStoreCacheEntry(absolute, {
        dev: statAfter.dev,
        ino: statAfter.ino,
        size: statAfter.size,
        mtimeNs: statAfter.mtimeNs,
        ctimeNs: statAfter.ctimeNs,
        cachedAt: Date.now(),
        data: frozen,
      });
    }
    return frozen;
  }

  private readUnsafe(): TasksFileData {
    this.ensureDirs();

    const snapshot = readPrivateFileState(this.tasksFile);
    if (!snapshot.state.exists || !('content' in snapshot)) {
      return { tasks: [] };
    }

    const raw = snapshot.content.toString('utf-8');

    try {
      const parsed = parseYaml(raw) as unknown;
      return TasksFileSchema.parse(normalizePersistedTasksFile(parsed));
    } catch (err) {
      log.error('tasks.yaml is broken. Keeping file untouched.', { file: this.tasksFile, error: String(err) });
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Invalid tasks.yaml: ${this.tasksFile}. Please fix the file and retry. Cause: ${reason}`,
      );
    }
  }

  private writeUnsafe(state: TasksFileData): void {
    const absolute = path.resolve(this.tasksFile);
    taskStoreCache.delete(absolute);
    try {
      this.ensureDirs();
      const yaml = stringifyYaml(serializeTasksFileData(state));
      writePrivateFileWithMode(this.tasksFile, yaml, 0o600);
    } finally {
      taskStoreCache.delete(absolute);
    }
  }

  private withLock<T>(fn: () => T, onAcquisitionError?: FileLockAcquisitionErrorHandler): T {
    if (this.locked) {
      throw new Error('TaskStore: reentrant lock detected');
    }
    this.locked = true;
    try {
      this.ensureDirs();
      return withFileLock(this.lockFile, fn, { onAcquisitionError: onAcquisitionError ?? this.onAcquisitionError, directCreate: true });
    } finally {
      this.locked = false;
    }
  }
}
