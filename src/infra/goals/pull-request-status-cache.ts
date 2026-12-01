import type { PrStatusFetchOptions } from '../../core/workflow/system/pr-execution-context.js';
import type { PrMergeStatus } from '../github/pr-status.js';
import type { GitHubPullRequestTarget } from '../github/pull-request-target.js';

export type FetchPrMergeStatus = (
  target: GitHubPullRequestTarget, cwd: string, options?: PrStatusFetchOptions,
) => Promise<PrMergeStatus>;

export const OPEN_PR_STATUS_TTL_MS = 60_000;
/** A closed PR can be reopened, so it is re-read, but rarely. */
export const CLOSED_PR_STATUS_TTL_MS = 10 * 60_000;
export const PR_STATUS_FAILURE_BACKOFF_MS = 60_000;
/** While reads fail, an older result is no longer returned. */
export const PR_STATUS_STALE_LIMIT_MS = 15 * 60_000;

interface InflightRead {
  readonly controller: AbortController;
  promise?: Promise<PrMergeStatus>;
  waiters: number;
  settled: boolean;
}

interface Entry {
  status?: PrMergeStatus;
  fetchedAt?: number;
  failedAt?: number;
  failure?: unknown;
  inflight?: InflightRead;
  /** Start order of the read whose outcome is saved, so an older read never overwrites a newer one. */
  savedRead?: number;
}

export interface ReadPrMergeStatusOptions {
  signal?: AbortSignal;
  /** Re-read an open or closed PR even within its TTL and past a failure backoff. Merged PRs and shared reads still apply. */
  refresh?: boolean;
}

/**
 * Bounds `gh pr view` calls, which share GitHub's hourly GraphQL budget:
 * a merged PR is read once per process, a closed or open PR at most once per its TTL,
 * concurrent reads of the same PR share one call, and a failed read is not retried
 * until the backoff passes (a result younger than the stale limit is returned meanwhile, except to a refresh).
 */
export class PrMergeStatusCache {
  private readonly entries = new Map<string, Entry>();
  private reads = 0;

  constructor(
    private readonly fetch: FetchPrMergeStatus,
    private readonly now: () => number = () => Date.now(),
  ) {}

  clear(): void {
    this.entries.clear();
  }

  async read(target: GitHubPullRequestTarget, cwd: string, options: ReadPrMergeStatusOptions = {}): Promise<PrMergeStatus> {
    options.signal?.throwIfAborted();
    const entry = this.entries.get(target.url) ?? {};
    this.entries.set(target.url, entry);
    if (entry.status?.state === 'MERGED') return entry.status;
    // A refresh must see a state newer than its own call, so it does not join a read that started earlier.
    if (!options.refresh && entry.inflight !== undefined) return this.awaitInflight(entry, entry.inflight, options);
    const now = this.now();
    if (!options.refresh && entry.status !== undefined && now - entry.fetchedAt! < this.ttl(entry.status)) return entry.status;
    // A refresh always asks GitHub, even while an earlier failure is still in its backoff.
    if (!options.refresh && entry.failedAt !== undefined && now - entry.failedAt < PR_STATUS_FAILURE_BACKOFF_MS) {
      return this.lastKnown(entry, now);
    }
    return this.startRead(entry, target, cwd, options);
  }

  private startRead(
    entry: Entry, target: GitHubPullRequestTarget, cwd: string, options: ReadPrMergeStatusOptions,
  ): Promise<PrMergeStatus> {
    const read = ++this.reads;
    const isLatest = (): boolean => {
      if (entry.savedRead !== undefined && entry.savedRead > read) return false;
      entry.savedRead = read;
      return true;
    };
    const controller = new AbortController();
    const inflight: InflightRead = { controller, waiters: 0, settled: false };
    return this.awaitInflight(entry, inflight, options, () => {
      let raw: Promise<PrMergeStatus>;
      try {
        raw = this.fetch(target, cwd, { signal: controller.signal });
      } catch (error) {
        raw = Promise.reject(error);
      }
      const shared = raw.then((status) => {
        inflight.settled = true;
        // A read cancelled by every caller must not poison the cache or move savedRead.
        if (!controller.signal.aborted && isLatest()) {
          Object.assign(entry, { status, fetchedAt: this.now(), failedAt: undefined, failure: undefined });
        }
        return status;
      }, (error: unknown) => {
        inflight.settled = true;
        if (!controller.signal.aborted && isLatest()) {
          Object.assign(entry, { failedAt: this.now(), failure: error });
        }
        throw error;
      }).finally(() => {
        inflight.settled = true;
        if (entry.inflight === inflight) entry.inflight = undefined;
      });
      shared.catch(() => {});
      inflight.promise = shared;
      if (!controller.signal.aborted) entry.inflight = inflight;
      return shared;
    });
  }

  private createWaiter(
    entry: Entry, inflight: InflightRead, signal: AbortSignal | undefined, onCallerAbort: (reason: unknown) => void,
  ): () => void {
    let released = false;
    inflight.waiters += 1;
    const release = (isAbort: boolean, reason?: unknown): void => {
      if (released) return;
      released = true;
      signal?.removeEventListener('abort', onAbort);
      inflight.waiters -= 1;
      if (isAbort && inflight.waiters === 0 && !inflight.settled) {
        // Detach synchronously so a new caller starts a fresh read instead of joining an aborting one.
        if (entry.inflight === inflight) entry.inflight = undefined;
        inflight.controller.abort(reason);
      }
    };
    const onAbort = (): void => {
      const reason = signal!.reason;
      release(true, reason);
      onCallerAbort(reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    return () => release(false);
  }

  private awaitInflight(
    entry: Entry, inflight: InflightRead, options: ReadPrMergeStatusOptions, start?: () => Promise<PrMergeStatus>,
  ): Promise<PrMergeStatus> {
    return new Promise<PrMergeStatus>((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void): void => {
        if (done) return;
        done = true;
        fn();
      };
      const detach = this.createWaiter(entry, inflight, options.signal, (reason) => finish(() => reject(reason)));
      const promise = start !== undefined ? start() : inflight.promise!;
      promise.then((status) => {
        detach();
        finish(() => resolve(status));
      }, (error: unknown) => {
        detach();
        finish(() => {
          if (options.refresh) { reject(error); return; }
          try { resolve(this.lastKnown(entry, this.now(), error)); }
          catch (fallbackError) { reject(fallbackError); }
        });
      });
    });
  }

  private ttl(status: PrMergeStatus): number {
    return status.state === 'CLOSED' ? CLOSED_PR_STATUS_TTL_MS : OPEN_PR_STATUS_TTL_MS;
  }

  private lastKnown(entry: Entry, now: number, fallbackError?: unknown): PrMergeStatus {
    if (entry.status !== undefined && now - entry.fetchedAt! <= PR_STATUS_STALE_LIMIT_MS) return entry.status;
    throw entry.failure ?? fallbackError;
  }
}
