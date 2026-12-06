import { createHash } from 'node:crypto';
import { DirectorRegistrationProgressSchema, type DirectorRegistrationProgress } from '../../core/daemon/goalRegistration.js';
import { lstat, opendir, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import { currentIpcTiming } from '../../shared/utils/ipc-request-timing.js';
import type { TurnIdentity, TurnResult } from '../../core/daemon/messages.js';
import { isDirectorDelegation, type ManagerDelegationRef } from '../../core/daemon/managerResult.js';
import type { AcceptedEvent, WatchObservation } from '../../core/daemon/events.js';
import type { ConversationTurns, EventStore, StoredEvent } from '../../core/daemon/ports.js';
import { conversationId as idForAssignment } from '../conversations/identity.js';
import type { ConversationAssignment } from '../conversations/schema.js';
import { AcceptedEventSchema, EventRecordSchema, EventRecordWriteSchema, isRetiredWatchEvent, storedStandaloneInboxAnswer, TurnResultSchema, StoredTurnSchema, type EventRecord } from './eventRecord.js';
import { ensurePrivateDirectory, hasCode, readEntirePrivateFile, writePrivateFile } from './privateFile.js';
import { FileAsyncLock } from './lock.js';
import { ConversationStateStore } from './conversationStateStore.js';
import { DaemonPersistedFiles } from './persistedFiles.js';

const fileKey = (id: string): string => createHash('sha256').update(id).digest('hex');
const requestKey = (event: AcceptedEvent): string => JSON.stringify([event.conversationId, event.requestId]);
const directorId = idForAssignment({ kind: 'daemon' });
type DirectorStateObservation = Extract<WatchObservation, { kind: 'director_state_changed' }>;
type DirectorObservationEvent = AcceptedEvent & {
  event: Extract<AcceptedEvent['event'], { kind: 'watch_observation' }> & { observation: DirectorStateObservation };
};
function isDirectorObservation(event: AcceptedEvent): event is DirectorObservationEvent {
  return event.conversationId === directorId && event.event.kind === 'watch_observation'
    && event.event.observation.kind === 'director_state_changed';
}

type StoredTurn = Awaited<ReturnType<ConversationTurns['readTurns']>>[number];
// A replacement can keep the same inode, mtime, and size (in-place overwrite
// with utimes restored), so ctime and dev are part of the identity as well.
type FileStamp = { dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint };
// A rebuilt daemon-events directory can reuse inodes, so birthtime keeps a
// recreated directory from being mistaken for the previous one.
type DirectoryStamp = { dev: bigint; ino: bigint; birthtimeNs: bigint };
type IndexedRole =
  | { readonly kind: 'delegation'; readonly managerId: string }
  | { readonly kind: 'observation' }
  | { readonly kind: 'other' };
// The single path ledger. Every secondary index can be derived from it in
// O(1) per entry, so forgetting a file never scans the whole index.
type IndexedEntry = {
  readonly path: string;
  readonly stamp: FileStamp;
  readonly eventId: string;
  readonly requestKey: string;
  readonly acceptedSequence: number;
  readonly conversationId: string;
  readonly operationId: string;
  readonly role: IndexedRole;
};
// 20,000 turns hold a few tens of megabytes at the sizes seen in practice.
// A limit below the event count of one conversation would evict and read
// that conversation's files again on every call.
const SETTLED_TURN_LIMIT = 20_000;

// readTurns checks every kept turn on every call. Awaiting the stats one by
// one costs about twice the CPU of issuing them in batches.
const STAMP_BATCH = 64;

async function fileStamp(path: string): Promise<FileStamp | undefined> {
  try {
    const info = await lstat(path, { bigint: true });
    // O_NOFOLLOW on the read side does not follow a link either; refuse one here.
    if (!info.isFile()) throw new Error(`Invalid stored event file: ${path}`);
    return { dev: info.dev, ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, size: info.size };
  } catch (error) { if (hasCode(error, 'ENOENT')) return undefined; throw error; }
}

async function directoryStamp(path: string): Promise<DirectoryStamp> {
  try {
    const info = await lstat(path, { bigint: true });
    return { dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs };
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    // Another process can remove the directory between the mkdir and the
    // lstat; recreate it and take the stamp of the new one.
    await ensurePrivateDirectory(path);
    const info = await lstat(path, { bigint: true });
    return { dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs };
  }
}

async function fileStamps(paths: readonly string[]): Promise<(FileStamp | undefined)[]> {
  const stamps: (FileStamp | undefined)[] = [];
  for (let start = 0; start < paths.length; start += STAMP_BATCH) {
    stamps.push(...await Promise.all(paths.slice(start, start + STAMP_BATCH).map(fileStamp)));
  }
  return stamps;
}

function sameStamp(left: FileStamp, right: FileStamp): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs && left.size === right.size;
}

function sameDirectoryStamp(left: DirectoryStamp, right: DirectoryStamp): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function roleOf(event: AcceptedEvent): IndexedRole {
  if (isDirectorDelegation(event)) return { kind: 'delegation', managerId: event.conversationId };
  if (isDirectorObservation(event)) return { kind: 'observation' };
  return { kind: 'other' };
}

function sameRole(left: IndexedRole, right: IndexedRole): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind !== 'delegation' || right.kind !== 'delegation' || left.managerId === right.managerId;
}

// The index is only a hint. Every read compares the record it actually loaded
// against the entry, so a file replaced behind the index is never returned.
function matchesIndexed(entry: IndexedEntry, record: EventRecord): boolean {
  const { event } = record;
  return entry.eventId === event.eventId
    && entry.requestKey === requestKey(event)
    && entry.acceptedSequence === event.acceptedSequence
    && entry.conversationId === event.conversationId
    && entry.operationId === event.operationId
    && sameRole(entry.role, roleOf(event));
}

function toStoredTurn(record: EventRecord): StoredTurn {
  const { event } = record;
  const message = event.event.kind === 'human_command' && event.event.command.kind === 'message'
    && event.event.command.display !== false ? event.event.command.text : undefined;
  return { operationId: event.operationId, ...(message === undefined ? {} : { message }),
    acceptedSequence: event.acceptedSequence, pending: record.state === 'queued',
    ...(event.event.kind === 'human_command' && event.event.command.kind === 'delete_director_goal'
      ? { directorGoalDeletion: true } : {}),
    ...(record.state === 'settled' ? { outcome: record.result.outcome } : {}) };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function toDirectorDelegation(record: EventRecord) {
  const { event, state } = record;
  if (!isDirectorDelegation(event)) throw new Error('Stored director delegation identity mismatch');
  const outcome = state === 'settled' || state === 'settling' ? record.result.outcome : undefined;
  const result = outcome?.kind === 'completed' ? outcome.result : outcome;
  let reply = result !== undefined && 'message' in result ? result.message ?? null : null;
  if (record.registration?.state === 'returned') {
    if (event.event.registration === undefined || record.registration.decision?.kind !== 'return') {
      throw new Error('Returned director registration requires the approved proposal and return reason');
    }
    reply = JSON.stringify({ state: 'returned', proposal: event.event.registration, reason: record.registration.decision.reason });
  }
  return {
    operationId: event.operationId, managerId: event.conversationId, requestedAt: event.occurredAt, origin: event.event.origin ?? null,
    request: event.event.text, state, outcome: result?.kind ?? null,
    reply,
  };
}
function summarizeDirectorDelegation(record: EventRecord) {
  const { request, reply, ...details } = toDirectorDelegation(record);
  return { ...details, requestPreview: truncateUtf8(request, 384).value, requestBytes: Buffer.byteLength(request),
    replyPreview: reply === null ? null : truncateUtf8(reply, 384).value, replyBytes: reply === null ? null : Buffer.byteLength(reply) };
}

export class FileEventStore implements EventStore, ConversationTurns {
  private readonly directory: string;
  private readonly ids = new Map<string, string>();
  private readonly requests = new Map<string, string>();
  private readonly sequences = new Map<number, string>();
  private readonly byConversation = new Map<string, Map<string, string>>();
  private readonly directorDelegations = new Map<string, { path: string; sequence: number; managerId: string }>();
  private readonly directorObservations = new Map<string, string>();
  private readonly byPath = new Map<string, IndexedEntry>();
  // A settled record is never written again, so its turn is read from the
  // file once. The stamp detects a file that was removed by hand and created
  // again under the same event id, or overwritten in place. Entries are
  // ordered least recently used first.
  private readonly settledTurns = new Map<string, { turn: StoredTurn; stamp: FileStamp }>();
  private readonly settledTurnLimit: number;
  private readonly lock = new FileAsyncLock();
  private readonly conversations: ConversationStateStore;
  private readonly files: DaemonPersistedFiles;
  private currentDirectoryStamp: DirectoryStamp | undefined;
  private lastSequence = 0;

  constructor(configDirectory: string, private readonly routing?: {
    permits(assignment: ConversationAssignment, id: string): Promise<boolean>;
  }, options?: { settledTurnLimit?: number }) {
    this.settledTurnLimit = options?.settledTurnLimit ?? SETTLED_TURN_LIMIT;
    this.directory = join(configDirectory, 'daemon-events');
    this.conversations = new ConversationStateStore(configDirectory);
    this.files = new DaemonPersistedFiles(configDirectory);
  }

  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    return this.lock.exclusive(join(this.directory, '.lock'), action, { signal: new AbortController().signal, timeoutMs: 5000 });
  }

  private async read(path: string): Promise<EventRecord> {
    const record = await this.readStored(path);
    if (record === undefined) throw new Error(`Missing stored event: ${path}`);
    return record;
  }

  // The rollback in accept() unlinks after releasing the lock, so a file
  // another instance has just confirmed in refresh() can still disappear
  // before it is read. Callers that iterate stored events tolerate the
  // disappearance through this variant instead of failing the whole read.
  private async readStored(path: string): Promise<EventRecord | undefined> {
    const content = await readEntirePrivateFile(path);
    if (content === undefined) return undefined;
    const input: unknown = JSON.parse(content.toString('utf8'));
    const record = EventRecordSchema.parse(input);
    if (path !== this.path(record.event.eventId)) throw new Error('Stored event identity mismatch');
    if (record.state === 'running') this.assertTurn(record.event, record.turn);
    if (record.state === 'settling' || record.state === 'settled') this.assertResult(record.event, record.result);
    const event = await this.restoreStandaloneInboxAnswer(record.event);
    if (record.state === 'settling' || record.state === 'settled') return { ...record, event, result: { ...record.result, event } };
    return { ...record, event };
  }

  private async restoreStandaloneInboxAnswer(saved: AcceptedEvent): Promise<AcceptedEvent> {
    const answer = storedStandaloneInboxAnswer(saved);
    if (answer === undefined || saved.event.kind !== 'director_message' || this.routing === undefined) return saved;
    const savedAssignment = (await this.conversations.read(saved.conversationId))?.state.assignment;
    if (savedAssignment === undefined || savedAssignment.kind === 'daemon') return saved;
    const repositories = savedAssignment.kind === 'repository' ? [savedAssignment.repositoryDirectory]
      : await this.files.readWorkspaceRepositories(savedAssignment.workspaceId);
    // 保存済み assignment は探索候補であり、現在の配送先を保証しない。
    for (const repository of repositories) {
      let inboxDirectory: string;
      try {
        if (!await this.routing.permits({ kind: 'repository', repositoryDirectory: repository }, saved.conversationId)) continue;
        inboxDirectory = await this.files.inboxDirectory(repository);
      } catch (error) { if (hasCode(error, 'ENOENT')) continue; throw error; }
      const expected = `standalone-answer-${createHash('sha256').update(JSON.stringify([inboxDirectory, answer.questionId])).digest('hex')}`;
      // 旧 inbox の createdAt は回答日時とは別に採番される。
      if (saved.eventId === expected) return { ...saved, event: { ...saved.event, inquiryAnswer: answer } };
    }
    return saved;
  }

  private path(eventId: string): string { return join(this.directory, `${fileKey(eventId)}.json`); }

  // Registers one record under a stamp taken before it was read. The path is
  // forgotten first so a replacement never collides with its own old keys.
  private index(record: EventRecord, path: string, stamp: FileStamp): void {
    if (this.byPath.has(path)) this.forget(path);
    const { event } = record;
    const request = requestKey(event);
    const previous = this.requests.get(request);
    const sequence = this.sequences.get(event.acceptedSequence);
    if (previous !== undefined && previous !== path || sequence !== undefined && sequence !== event.eventId) throw new Error('Conflicting stored event index');
    const role = roleOf(event);
    this.byPath.set(path, {
      path, stamp, eventId: event.eventId, requestKey: request, acceptedSequence: event.acceptedSequence,
      conversationId: event.conversationId, operationId: event.operationId, role,
    });
    this.ids.set(event.eventId, path);
    this.requests.set(request, path);
    this.sequences.set(event.acceptedSequence, event.eventId);
    let conversation = this.byConversation.get(event.conversationId);
    if (conversation === undefined) {
      conversation = new Map<string, string>();
      this.byConversation.set(event.conversationId, conversation);
    }
    conversation.set(event.eventId, path);
    if (role.kind === 'delegation') {
      this.directorDelegations.set(event.operationId, { path, sequence: event.acceptedSequence, managerId: event.conversationId });
    } else if (role.kind === 'observation') {
      this.directorObservations.set(event.operationId, path);
    }
    this.lastSequence = Math.max(this.lastSequence, event.acceptedSequence);
    // Restore and refresh already read the record, so a settled turn needs no second read.
    this.cacheSettledTurn(path, record, stamp);
  }

  private cacheSettledTurn(path: string, record: EventRecord, stamp: FileStamp): StoredTurn | undefined {
    if (record.state !== 'settled') return undefined;
    // Later reads return the same object, so a caller must not be able to change it.
    const turn = deepFreeze(toStoredTurn(record));
    this.settledTurns.delete(path);
    this.settledTurns.set(path, { turn, stamp });
    for (const oldest of this.settledTurns.keys()) {
      if (this.settledTurns.size <= this.settledTurnLimit) break;
      this.settledTurns.delete(oldest);
    }
    return turn;
  }

  // Removes every index entry derived from a path in O(1). The secondary
  // maps are keyed through the entry, so no map is scanned.
  private forget(path: string): void {
    this.settledTurns.delete(path);
    const entry = this.byPath.get(path);
    if (entry === undefined) return;
    this.byPath.delete(path);
    if (this.ids.get(entry.eventId) === path) this.ids.delete(entry.eventId);
    if (this.requests.get(entry.requestKey) === path) this.requests.delete(entry.requestKey);
    if (this.sequences.get(entry.acceptedSequence) === entry.eventId) {
      this.sequences.delete(entry.acceptedSequence);
      if (entry.acceptedSequence === this.lastSequence) this.lastSequence = Math.max(0, ...this.sequences.keys());
    }
    const conversation = this.byConversation.get(entry.conversationId);
    if (conversation !== undefined) {
      if (conversation.get(entry.eventId) === path) conversation.delete(entry.eventId);
      if (conversation.size === 0) this.byConversation.delete(entry.conversationId);
    }
    if (entry.role.kind === 'delegation' && this.directorDelegations.get(entry.operationId)?.path === path) {
      this.directorDelegations.delete(entry.operationId);
    }
    if (entry.role.kind === 'observation' && this.directorObservations.get(entry.operationId) === path) {
      this.directorObservations.delete(entry.operationId);
    }
  }

  private clearAll(): void {
    this.ids.clear();
    this.requests.clear();
    this.sequences.clear();
    this.byConversation.clear();
    this.directorDelegations.clear();
    this.directorObservations.clear();
    this.byPath.clear();
    this.settledTurns.clear();
    this.lastSequence = 0;
  }

  async readTurns(conversationId: string): ReturnType<ConversationTurns['readTurns']> {
    const timing = currentIpcTiming();
    timing?.mark('eventStoreLockRequested');
    const turns = await this.exclusive(async () => {
      timing?.mark('eventStoreLockAcquired');
      const stamps = await this.refresh();
      timing?.mark('eventStoreIndexUpdated');
      const history: StoredTurn[] = [];
      // Completed turns and background-turn order must survive missed live
      // delivery. Read the durable events of this conversation through the
      // index that refresh() and accept() maintain, instead of reading every
      // event file in the shared directory on every call.
      const paths = [...this.byConversation.get(conversationId)?.values() ?? []];
      for (const path of paths) {
        const stamp = stamps.get(path);
        if (stamp === undefined) {
          this.forget(path);
          continue;
        }
        const settled = this.settledTurns.get(path);
        if (settled !== undefined && sameStamp(stamp, settled.stamp)) {
          this.settledTurns.delete(path);
          this.settledTurns.set(path, settled);
          history.push(settled.turn);
          continue;
        }
        if (settled !== undefined) this.settledTurns.delete(path);
        const record = await this.readStored(path);
        if (record === undefined) {
          this.forget(path);
          continue;
        }
        // Even a cache miss re-checks the loaded record against the index, so
        // a replacement between refresh() and this read is reconciled here.
        const entry = this.byPath.get(path);
        if (entry === undefined || !matchesIndexed(entry, record)) {
          this.forget(path);
          this.index(record, path, stamp);
        }
        // The replacement can move the record to a different conversation.
        // This check runs on every read, not only after a cache miss, so an
        // unsettled or evicted record never leaks into another conversation.
        if (record.event.conversationId !== conversationId) continue;
        history.push(this.cacheSettledTurn(path, record, stamp) ?? toStoredTurn(record));
      }
      return history.sort((left, right) => left.acceptedSequence - right.acceptedSequence);
    });
    return conversationId === directorId ? structuredClone(turns) : turns;
  }

  readDirectorDelegations(offset: number, limit: number, managerId: string | undefined, signal: AbortSignal, order?: 'newest_first') {
    return this.exclusive(async () => {
      // Bounded retry: a replacement can land between the index and the read.
      // The first pass reconciles and retries; the second pass drops anything
      // still inconsistent with the index instead of returning it.
      for (let pass = 0; pass < 2; pass++) {
        signal.throwIfAborted();
        const stamps = await this.refresh();
        const candidates = [...this.directorDelegations.entries()].filter(([, entry]) => managerId === undefined || entry.managerId === managerId)
          .sort(([, left], [, right]) => order === 'newest_first' ? right.sequence - left.sequence : left.sequence - right.sequence);
        const entries: ReturnType<typeof summarizeDirectorDelegation>[] = [];
        let totalCount = candidates.length;
        let drifted = false;
        for (const [operationId, entry] of candidates.slice(offset, offset + limit)) {
          signal.throwIfAborted();
          const record = await this.readStored(entry.path);
          if (record === undefined) {
            totalCount--;
            this.forget(entry.path);
            continue;
          }
          const consistent = isDirectorDelegation(record.event)
            && record.event.operationId === operationId
            && record.event.acceptedSequence === entry.sequence
            && (managerId === undefined || record.event.conversationId === managerId);
          if (!consistent) {
            const stamp = stamps.get(entry.path);
            this.forget(entry.path);
            if (stamp !== undefined) this.index(record, entry.path, stamp);
            if (pass === 0) { drifted = true; break; }
            totalCount--;
            continue;
          }
          entries.push(summarizeDirectorDelegation(record));
        }
        if (drifted) continue;
        return { entries, totalCount };
      }
      return { entries: [], totalCount: 0 };
    });
  }

  readPendingDirectorResults(candidates: readonly ManagerDelegationRef[], signal: AbortSignal) {
    return this.exclusive(async () => {
      signal.throwIfAborted();
      await this.refresh();
      const results = [];
      for (const candidate of candidates) {
        signal.throwIfAborted();
        const entry = this.directorDelegations.get(candidate.operationId);
        if (entry?.managerId !== candidate.managerId) continue;
        const record = await this.readStored(entry.path);
        if (record === undefined) {
          this.forget(entry.path);
          continue;
        }
        if ((record.state === 'settled' || record.state === 'settling') && record.result.outcome.kind !== 'deferred') results.push(candidate);
      }
      return results;
    });
  }

  async readDirectorDelegation(operationId: string, signal: AbortSignal) {
    const record = await this.readDirectorDelegationRecord(operationId, signal);
    return record === undefined ? undefined : toDirectorDelegation(record);
  }

  async readDirectorDelegationEvent(operationId: string, signal: AbortSignal) {
    const record = await this.readDirectorDelegationRecord(operationId, signal);
    if (record === undefined) return undefined;
    if (!isDirectorDelegation(record.event)) throw new Error('Stored director delegation identity mismatch');
    return record.event;
  }

  async readDirectorRegistration(operationId: string, signal: AbortSignal): Promise<DirectorRegistrationProgress | undefined> {
    const record = await this.readDirectorDelegationRecord(operationId, signal);
    if (record === undefined || record.event.event.kind !== 'director_message' || record.event.event.registration === undefined) {
      throw new Error('Approved director proposal required');
    }
    return record.registration;
  }

  async saveDirectorRegistration(operationId: string, progress: DirectorRegistrationProgress): Promise<void> {
    const value = DirectorRegistrationProgressSchema.parse(progress);
    await this.exclusive(async () => {
      await this.refresh();
      const entry = this.directorDelegations.get(operationId);
      if (entry === undefined) throw new Error('Missing director registration event');
      const record = await this.read(entry.path);
      if (record.event.event.kind !== 'director_message' || record.event.event.registration === undefined) {
        throw new Error('Approved director proposal required');
      }
      await this.writeIndexed({ ...record, registration: value });
    });
  }

  withDirectorRegistrationLock<T>(operationId: string, signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    return this.lock.exclusiveWithAcquisitionTimeout(join(this.directory, `registration-${fileKey(operationId)}.lock`), action,
      { signal, timeoutMs: 5000 });
  }

  private readDirectorDelegationRecord(operationId: string, signal: AbortSignal) {
    return this.exclusive(async () => {
      for (let pass = 0; pass < 2; pass++) {
        signal.throwIfAborted();
        const stamps = await this.refresh();
        const entry = this.directorDelegations.get(operationId);
        if (entry === undefined) return undefined;
        const record = await this.readStored(entry.path);
        if (record === undefined) {
          this.forget(entry.path);
          return undefined;
        }
        if (!isDirectorDelegation(record.event) || record.event.operationId !== operationId) {
          const stamp = stamps.get(entry.path);
          this.forget(entry.path);
          if (stamp !== undefined) this.index(record, entry.path, stamp);
          continue;
        }
        return record;
      }
      return undefined;
    });
  }

  readDirectorObservation(operationId: string, signal: AbortSignal) {
    return this.exclusive(async () => {
      for (let pass = 0; pass < 2; pass++) {
        signal.throwIfAborted();
        const stamps = await this.refresh();
        const path = this.directorObservations.get(operationId);
        if (path === undefined) return undefined;
        const record = await this.readStored(path);
        if (record === undefined) {
          this.forget(path);
          return undefined;
        }
        if (!isDirectorObservation(record.event) || record.event.operationId !== operationId) {
          const stamp = stamps.get(path);
          this.forget(path);
          if (stamp !== undefined) this.index(record, path, stamp);
          continue;
        }
        return record.event.event.observation;
      }
      return undefined;
    });
  }

  // Reconciles the index with the directory and returns the current stamp of
  // every readable file. Changed files are forgotten before any is re-indexed
  // in a second phase, so two files that swap keys never collide.
  private async refresh(): Promise<Map<string, FileStamp>> {
    await ensurePrivateDirectory(this.directory);
    const currentDirectory = await directoryStamp(this.directory);
    if (this.currentDirectoryStamp !== undefined && !sameDirectoryStamp(this.currentDirectoryStamp, currentDirectory)) this.clearAll();
    this.currentDirectoryStamp = currentDirectory;
    const present = new Set<string>();
    for (const name of await readdir(this.directory)) {
      if (name.endsWith('.json')) present.add(join(this.directory, name));
    }
    // A file another instance indexed can disappear afterwards (the rollback
    // in accept() unlinks after releasing the lock). Drop index entries whose
    // file is gone before registering new files.
    for (const path of [...this.byPath.keys()]) {
      if (!present.has(path)) this.forget(path);
    }
    const paths = [...present];
    const stamps = await fileStamps(paths);
    const current = new Map<string, FileStamp>();
    const toIndex: { path: string; stamp: FileStamp }[] = [];
    for (const [position, path] of paths.entries()) {
      const stamp = stamps[position];
      if (stamp === undefined) {
        this.forget(path);
        continue;
      }
      current.set(path, stamp);
      const indexed = this.byPath.get(path);
      if (indexed === undefined || !sameStamp(indexed.stamp, stamp)) {
        // Discard the old entry and any cached turn before the second phase,
        // so every changed path is forgotten before any is re-indexed.
        if (indexed !== undefined) this.forget(path);
        toIndex.push({ path, stamp });
      }
    }
    for (const { path, stamp } of toIndex) {
      const record = await this.readStored(path);
      if (record === undefined) {
        this.forget(path);
        current.delete(path);
        continue;
      }
      this.index(record, path, stamp);
    }
    return current;
  }

  private async write(record: EventRecord): Promise<FileStamp> {
    const path = this.path(record.event.eventId);
    await writePrivateFile(path, JSON.stringify(EventRecordWriteSchema.parse(record)));
    // A settled turn cached from the previous contents of this path is stale.
    this.settledTurns.delete(path);
    const stamp = await fileStamp(path);
    if (stamp === undefined) throw new Error(`Missing stored event: ${path}`);
    return stamp;
  }

  // Updates the index in place for this instance's own state transitions so
  // the next refresh() does not read the file again. An instance that never
  // refreshed has no entry and is left untouched.
  private async writeIndexed(record: EventRecord): Promise<void> {
    const path = this.path(record.event.eventId);
    const stamp = await this.write(record);
    const existing = this.byPath.get(path);
    if (existing === undefined) return;
    if (matchesIndexed(existing, record)) this.byPath.set(path, { ...existing, stamp });
    else { this.forget(path); this.index(record, path, stamp); }
  }

  async accept(input: AcceptedEvent): ReturnType<EventStore['accept']> {
    // 呼出し元が await 中に変更しても、受付内容は変えない。
    const event = AcceptedEventSchema.parse(JSON.parse(JSON.stringify(input)) as unknown);
    let writing = false;
    try {
      return await this.exclusive(async () => {
        await this.refresh();
        // A replacement between refresh() and the read can make a hit stale;
        // re-index and re-evaluate a bounded number of times.
        for (let attempt = 0; attempt < 2; attempt++) {
          const path = this.ids.get(event.eventId) ?? this.requests.get(requestKey(event));
          if (path === undefined) break;
          const preStamp = this.byPath.get(path)?.stamp;
          const stored = await this.readStored(path);
          if (stored === undefined) {
            this.forget(path);
            continue;
          }
          const sameId = stored.event.eventId === event.eventId;
          const sameRequest = requestKey(stored.event) === requestKey(event);
          if (!sameId && !sameRequest) {
            this.forget(path);
            if (preStamp !== undefined) this.index(stored, path, preStamp);
            continue;
          }
          if (event.event.kind === 'director_message' && event.event.registration !== undefined
            && !isDeepStrictEqual(stored.event.event, event.event)) throw new Error('Conflicting approved director proposal');
          // 廃止した待機・実行中イベントを duplicate 経由で再びキューへ戻さない。
          const state = isRetiredWatchEvent(stored.event) && stored.state !== 'settling' ? 'settled' : stored.state;
          return { kind: 'duplicate', event: stored.event, state };
        }
        const record: EventRecord = { state: 'queued', event };
        const sequence = this.sequences.get(event.acceptedSequence);
        if (sequence !== undefined) throw new Error('Accepted sequence is already stored');
        writing = true;
        const stamp = await this.write(record);
        this.index(record, this.path(event.eventId), stamp);
        return { kind: 'stored' };
      });
    } catch (error) {
      if (writing) {
        // 保存後の応答・ロック解放の失敗でも、拒否した発言を復元させない。
        await unlink(this.path(event.eventId)).catch((cleanup: unknown) => { if (!hasCode(cleanup, 'ENOENT')) throw cleanup; });
        this.forget(this.path(event.eventId));
      }
      throw error;
    }
  }

  private assertTurn(event: AcceptedEvent, turn: TurnIdentity): void {
    StoredTurnSchema.parse({ conversationId: turn.conversationId, operationId: turn.operationId, generation: turn.generation });
    if (event.conversationId !== turn.conversationId || event.operationId !== turn.operationId) throw new Error('Turn does not match stored event');
  }

  private assertResult(event: AcceptedEvent, result: TurnResult): void {
    this.assertTurn(event, result);
    if (!isDeepStrictEqual(event, result.event)) throw new Error('Result does not match stored event');
  }

  async markStarted(eventId: string, turn: TurnIdentity): Promise<void> {
    await this.exclusive(async () => {
      const record = await this.read(this.path(eventId));
      this.assertTurn(record.event, turn);
      if (record.state !== 'queued') {
        const stored = record.state === 'running' ? record.turn : record.result;
        if (stored.generation !== turn.generation) throw new Error('Conflicting started turn');
        return;
      }
      await this.writeIndexed({ state: 'running', event: record.event, turn: { conversationId: turn.conversationId, operationId: turn.operationId, generation: turn.generation },
        ...(record.registration === undefined ? {} : { registration: record.registration }) });
    });
  }

  async saveResult(eventId: string, input: TurnResult): Promise<void> {
    const result = TurnResultSchema.parse(JSON.parse(JSON.stringify(input)) as unknown);
    await this.exclusive(async () => {
      const record = await this.read(this.path(eventId));
      this.assertResult(record.event, result);
      if (record.state === 'settling' || record.state === 'settled') {
        if (!isDeepStrictEqual(record.result, result)) throw new Error('Conflicting stored result');
        return;
      }
      if (record.state !== 'running' || record.turn.generation !== result.generation) throw new Error('Result has no matching running turn');
      await this.writeIndexed({ state: 'settling', event: record.event, result,
        ...(record.registration === undefined ? {} : { registration: record.registration }) });
    });
  }

  async markSettled(eventId: string, input: TurnResult): Promise<void> {
    const result = TurnResultSchema.parse(JSON.parse(JSON.stringify(input)) as unknown);
    await this.exclusive(async () => {
      const record = await this.read(this.path(eventId));
      if (result.outcome.kind === 'deferred' && record.state === 'queued' && isDeepStrictEqual(record.event, result.event)) return;
      if (record.state !== 'settling' && record.state !== 'settled' || !isDeepStrictEqual(record.result, result)) throw new Error('Result was not saved before settlement');
      if (record.state === 'settling') await this.writeIndexed(result.outcome.kind === 'deferred'
        ? { state: 'queued', event: record.event, ...(record.registration === undefined ? {} : { registration: record.registration }) } : { ...record, state: 'settled' });
    });
  }

  async restore(): ReturnType<EventStore['restore']> {
    return this.exclusive(async () => {
      await this.refresh();
      return { lastAcceptedSequence: this.lastSequence, pending: this.pending() };
    });
  }

  async hasImageReference(conversationId: string, imageId: string, activeOnly = false): Promise<boolean> {
    return this.conversations.withConversationLock(conversationId, async () => this.exclusive(async () => {
      const state = activeOnly ? (await this.conversations.read(conversationId))?.state : undefined;
      if (state?.interruptedImageAttachmentIds?.includes(imageId)) return true;
      if (state?.session.sessionId !== null && state?.session.imageAttachmentIds?.includes(imageId)) return true;
      // Task 1 sessions did not record ownership. Preserve their accepted images until an explicit session switch.
      const legacySession = state !== undefined && state.session.sessionId !== null && state.session.imageAttachmentIds === undefined;
      await ensurePrivateDirectory(this.directory);
      for await (const entry of await opendir(this.directory)) {
        if (!entry.name.endsWith('.json')) continue;
        const record = await this.readStored(join(this.directory, entry.name));
        if (record === undefined) continue;
        const event = record.event.event;
        if ((!activeOnly || legacySession || record.state !== 'settled')
          && record.event.conversationId === conversationId
          && (event.kind === 'director_message' && event.imageAttachmentIds?.includes(imageId)
            || event.kind === 'human_command' && event.command.kind === 'message' && event.command.imageAttachmentIds?.includes(imageId))) return true;
      }
      return false;
    }));
  }

  async hasGoalRegistration(repositoryDirectory: string, goalId: string): Promise<boolean> {
    await ensurePrivateDirectory(this.directory);
    for await (const entry of await opendir(this.directory)) {
      if (!entry.name.endsWith('.json')) continue;
      const record = await this.read(join(this.directory, entry.name));
      const { event } = record.event;
      if (event.kind === 'goal_registered' && event.repositoryDirectory === repositoryDirectory && event.goalId === goalId) return true;
    }
    return false;
  }

  private async *pending(): AsyncGenerator<StoredEvent> {
    for await (const entry of await opendir(this.directory)) {
      if (!entry.name.endsWith('.json')) continue;
      const record = await this.read(join(this.directory, entry.name));
      if (isRetiredWatchEvent(record.event) && record.state !== 'settling') continue;
      if (record.state === 'settling') yield { ...record, state: 'settling' };
      else if (record.state === 'queued') yield { state: 'queued', event: record.event };
      else if (record.state === 'running') yield { state: 'running', event: record.event, turn: record.turn };
    }
  }
}
