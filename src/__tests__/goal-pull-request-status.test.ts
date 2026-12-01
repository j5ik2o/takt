import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readGoalPullRequestStatus as readStatus, type ReadGoalPullRequestStatusOptions } from '../infra/goals/pull-request-status.js';
import { PrMergeStatusCache } from '../infra/goals/pull-request-status-cache.js';
import type { PrMergeStatus } from '../infra/github/pr-status.js';
import type { Goal } from '../infra/goals/schema.js';
import { goalRecord } from './helpers/goal-fixtures.js';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('../infra/github/pr-status.js', () => ({ fetchPrMergeStatus: fetch }));
let goal: Goal;
let now = 0;
let cache: PrMergeStatusCache;
const readGoalPullRequestStatus = (cwd: string, target: Goal, signal: AbortSignal | undefined, options: ReadGoalPullRequestStatusOptions = {}) =>
  readStatus(cwd, target, signal, { cache, ...options });
const response = () => ({ number: 1950, url: goal.pullRequest!.url, headRefName: goal.branch,
  baseRefName: goal.integrationBranch, baseRefOid: 'b'.repeat(40), mergeCommit: { oid: 'c'.repeat(40) }, state: 'MERGED' as const });
beforeEach(() => {
  goal = { ...goalRecord(), pullRequest: { number: 1950, url: 'https://github.com/example/project/pull/1950' } };
  fetch.mockReset().mockResolvedValue(response());
  now = 0;
  cache = new PrMergeStatusCache(fetch, () => now);
});

it.each(['OPEN', 'CLOSED', 'MERGED'])('returns matching PR evidence with state %s', async (state) => {
  fetch.mockResolvedValue({ ...response(), state });
  expect(await readGoalPullRequestStatus('/project', goal, undefined)).toEqual({ status: 'available',
    pullRequest: { ...response(), state } });
});

it('reads the saved PR identity with a shared cancellation signal distinct from the caller signal', async () => {
  const caller = new AbortController();
  await readGoalPullRequestStatus('/project', goal, caller.signal);
  expect(fetch).toHaveBeenCalledWith(
    expect.objectContaining({ number: 1950, url: goal.pullRequest!.url }),
    '/project',
    { signal: expect.any(AbortSignal) },
  );
  const fetchOptions = fetch.mock.calls[0]?.[2] as { signal?: AbortSignal } | undefined;
  expect(fetchOptions?.signal).not.toBe(caller.signal);
});

it.each([{ headRefName: 'other' }, { baseRefName: 'develop' }])('marks different goal branches as mismatched: %j', async (overrides) => {
  fetch.mockResolvedValue({ ...response(), ...overrides });
  expect(await readGoalPullRequestStatus('/project', goal, undefined)).toEqual({ status: 'mismatch' });
});

it('does not query GitHub when no PR is saved', async () => {
  delete goal.pullRequest;
  expect(await readGoalPullRequestStatus('/project', goal, undefined)).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it('does not query a URL whose PR number differs from the saved number', async () => {
  goal = { ...goal, pullRequest: { ...goal.pullRequest!, number: 1951 } };
  expect(await readGoalPullRequestStatus('/project', goal, undefined)).toEqual({ status: 'mismatch' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['invalid URL', 'gh failure'])('reports unavailable PR evidence after %s', async (condition) => {
  if (condition === 'invalid URL') goal = { ...goal, pullRequest: { number: 1950, url: 'invalid' } };
  else fetch.mockRejectedValue(new Error('not authenticated'));
  expect(await readGoalPullRequestStatus('/project', goal, undefined)).toEqual({ status: 'unavailable' });
});

it.each([false, true])('propagates cancellation during lookup when the fetch rejects=%s', async (reject) => {
  const controller = new AbortController();
  fetch.mockImplementation(async () => {
    controller.abort();
    if (reject) throw controller.signal.reason;
    return response();
  });
  await expect(readGoalPullRequestStatus('/project', goal, controller.signal)).rejects.toBe(controller.signal.reason);
});

it('does not start a lookup after cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(readGoalPullRequestStatus('/project', goal, controller.signal)).rejects.toBe(controller.signal.reason);
  expect(fetch).not.toHaveBeenCalled();
});

describe('gh pr view call budget', () => {
  const read = () => readGoalPullRequestStatus('/project', goal, undefined);
  const refresh = () => readGoalPullRequestStatus('/project', goal, undefined, { refresh: true });
  const rateLimited = () => new Error('GraphQL: API rate limit exceeded');
  const at = async (elapsed: number) => {
    now = elapsed;
    return read();
  };

  it('reads a merged PR once per process, even when asked to refresh', async () => {
    for (const elapsed of [0, 1, 60_000, 3_600_000]) expect(await at(elapsed)).toMatchObject({ pullRequest: { state: 'MERGED' } });
    expect(await refresh()).toMatchObject({ pullRequest: { state: 'MERGED' } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reuses a closed PR for 10 minutes, then re-reads it because it can be reopened', async () => {
    fetch.mockResolvedValueOnce({ ...response(), state: 'CLOSED' }).mockResolvedValueOnce({ ...response(), state: 'OPEN' });
    await at(0);
    expect(await at(599_999)).toMatchObject({ pullRequest: { state: 'CLOSED' } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await at(600_000)).toMatchObject({ pullRequest: { state: 'OPEN' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('reuses an open PR within 60 seconds and re-reads it after', async () => {
    fetch.mockResolvedValue({ ...response(), state: 'OPEN' });
    await at(0);
    await at(59_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await at(60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['OPEN', 'CLOSED'] as const)('re-reads a %s PR when the caller asks for a fresh state', async (state) => {
    fetch.mockResolvedValueOnce({ ...response(), state }).mockResolvedValueOnce(response());
    await read();
    expect(await refresh()).toMatchObject({ pullRequest: { state: 'MERGED' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('reads each PR once when one request lists it several times concurrently', async () => {
    let resolve!: (value: PrMergeStatus) => void;
    fetch.mockReturnValue(new Promise((r) => { resolve = r; }));
    const other = { ...goal, pullRequest: { number: 1951, url: 'https://github.com/example/project/pull/1951' } };
    const reads = [read(), read(), read(), readGoalPullRequestStatus('/project', other, undefined)];
    resolve({ ...response(), state: 'OPEN' });
    await Promise.all(reads);
    expect(fetch.mock.calls.map(([target]) => target.number)).toEqual([1950, 1951]);
  });

  it('cancels only the caller that aborts a shared read', async () => {
    let resolve!: (value: PrMergeStatus) => void;
    let fetchSignal: AbortSignal | undefined;
    fetch.mockImplementation((_target: unknown, _cwd: unknown, options?: { signal?: AbortSignal }) => {
      fetchSignal = options?.signal;
      return new Promise((r) => { resolve = r; });
    });
    const first = new AbortController();
    const joiner = new AbortController();
    const firstRead = readGoalPullRequestStatus('/project', goal, first.signal);
    const joinerRead = readGoalPullRequestStatus('/project', goal, joiner.signal);
    const otherRead = read();
    first.abort();
    await expect(firstRead).rejects.toBe(first.signal.reason);
    expect(fetchSignal?.aborted).toBe(false);
    joiner.abort();
    await expect(joinerRead).rejects.toBe(joiner.signal.reason);
    expect(fetchSignal?.aborted).toBe(false);
    resolve({ ...response(), state: 'OPEN' });
    expect(await otherRead).toMatchObject({ status: 'available', pullRequest: { state: 'OPEN' } });
    expect(await read()).toMatchObject({ status: 'available' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns the last status without retrying while gh is rate limited', async () => {
    fetch.mockResolvedValueOnce({ ...response(), state: 'OPEN' }).mockRejectedValue(rateLimited());
    await at(0);
    expect(await at(60_000)).toMatchObject({ status: 'available', pullRequest: { state: 'OPEN' } });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const elapsed of [60_001, 90_000, 119_999]) {
      expect(await at(elapsed)).toMatchObject({ status: 'available', pullRequest: { state: 'OPEN' } });
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    await at(120_000);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('stops returning a status older than 15 minutes while reads keep failing', async () => {
    fetch.mockResolvedValueOnce({ ...response(), state: 'OPEN' }).mockRejectedValue(rateLimited());
    await at(0);
    expect(await at(900_000)).toMatchObject({ status: 'available' });
    expect(await at(900_001)).toEqual({ status: 'unavailable' });
    expect(await at(1_000_000)).toEqual({ status: 'unavailable' });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not give a refresh an old closed state while gh is failing', async () => {
    fetch.mockResolvedValueOnce({ ...response(), state: 'CLOSED' }).mockRejectedValue(rateLimited());
    await at(0);
    now = 300_000;
    expect(await refresh()).toEqual({ status: 'unavailable' });
    now = 330_000;
    expect(await refresh()).toEqual({ status: 'unavailable' });
    expect(await read()).toMatchObject({ status: 'available', pullRequest: { state: 'CLOSED' } });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('starts a new read for a refresh instead of joining an earlier one, and keeps the newer result', async () => {
    let resolveOlder!: (value: PrMergeStatus) => void;
    fetch.mockReturnValueOnce(new Promise((r) => { resolveOlder = r; })).mockResolvedValueOnce(response());
    const older = read();
    expect(await refresh()).toMatchObject({ pullRequest: { state: 'MERGED' } });
    resolveOlder({ ...response(), state: 'OPEN' });
    expect(await older).toMatchObject({ pullRequest: { state: 'OPEN' } });
    now = 3_600_000;
    expect(await read()).toMatchObject({ pullRequest: { state: 'MERGED' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('reads the current Date.now when no clock is injected', async () => {
    // Built before the spy, like the process-wide cache that tests cannot rebuild.
    cache = new PrMergeStatusCache(fetch);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      fetch.mockResolvedValue({ ...response(), state: 'OPEN' });
      await read();
      clock.mockReturnValue(1_060_000);
      await read();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('does not retry a failed first read until the backoff passes', async () => {
    fetch.mockRejectedValue(rateLimited());
    expect(await at(0)).toEqual({ status: 'unavailable' });
    expect(await at(59_999)).toEqual({ status: 'unavailable' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('bypasses failure backoff on refresh after an initial gh failure', async () => {
    fetch.mockRejectedValueOnce(rateLimited()).mockResolvedValueOnce(response());
    expect(await at(0)).toEqual({ status: 'unavailable' });
    expect(await at(5_000)).toEqual({ status: 'unavailable' });
    expect(fetch).toHaveBeenCalledTimes(1);
    now = 10_000;
    expect(await refresh()).toMatchObject({ status: 'available', pullRequest: { state: 'MERGED' } });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await at(15_000)).toMatchObject({ status: 'available', pullRequest: { state: 'MERGED' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('bypasses failure backoff on refresh when a previous status is cached', async () => {
    fetch
      .mockResolvedValueOnce({ ...response(), state: 'OPEN' })
      .mockRejectedValueOnce(rateLimited())
      .mockResolvedValueOnce({ ...response(), state: 'CLOSED' });
    expect(await at(0)).toMatchObject({ status: 'available', pullRequest: { state: 'OPEN' } });
    expect(await at(60_000)).toMatchObject({ status: 'available', pullRequest: { state: 'OPEN' } });
    expect(fetch).toHaveBeenCalledTimes(2);
    now = 90_000;
    expect(await refresh()).toMatchObject({ status: 'available', pullRequest: { state: 'CLOSED' } });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(await at(95_000)).toMatchObject({ status: 'available', pullRequest: { state: 'CLOSED' } });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('aborts the underlying fetch signal immediately when the sole caller aborts', async () => {
    let fetchSignal: AbortSignal | undefined;
    fetch.mockImplementation((_target: unknown, _cwd: unknown, options?: { signal?: AbortSignal }) => {
      fetchSignal = options?.signal;
      return new Promise<PrMergeStatus>(() => {});
    });
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    const pending = readGoalPullRequestStatus('/project', goal, controller.signal);
    expect(fetchSignal).toBeInstanceOf(AbortSignal);
    expect(fetchSignal).not.toBe(controller.signal);
    expect(fetchSignal!.aborted).toBe(false);
    controller.abort(reason);
    expect(fetchSignal!.aborted).toBe(true);
    expect(fetchSignal!.reason).toBe(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it('keeps a shared read running while one of two callers remains and aborts it once the second caller aborts', async () => {
    let fetchSignal: AbortSignal | undefined;
    fetch.mockImplementation((_target: unknown, _cwd: unknown, options?: { signal?: AbortSignal }) => {
      fetchSignal = options?.signal;
      return new Promise<PrMergeStatus>(() => {});
    });
    const first = new AbortController();
    const second = new AbortController();
    const firstReason = new Error('first cancelled');
    const secondReason = new Error('second cancelled');
    const firstRead = readGoalPullRequestStatus('/project', goal, first.signal);
    const secondRead = readGoalPullRequestStatus('/project', goal, second.signal);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetchSignal).toBeInstanceOf(AbortSignal);
    first.abort(firstReason);
    await expect(firstRead).rejects.toBe(firstReason);
    expect(fetchSignal!.aborted).toBe(false);
    second.abort(secondReason);
    expect(fetchSignal!.aborted).toBe(true);
    expect(fetchSignal!.reason).toBe(secondReason);
    await expect(secondRead).rejects.toBe(secondReason);
  });

  it('aborts a shared read when two concurrent callers share the same AbortSignal', async () => {
    let fetchSignal: AbortSignal | undefined;
    fetch.mockImplementation((_target: unknown, _cwd: unknown, options?: { signal?: AbortSignal }) => {
      fetchSignal = options?.signal;
      return new Promise<PrMergeStatus>(() => {});
    });
    const controller = new AbortController();
    const reason = new Error('shared signal aborted');
    const firstRead = readGoalPullRequestStatus('/project', goal, controller.signal);
    const secondRead = readGoalPullRequestStatus('/project', goal, controller.signal);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetchSignal).toBeInstanceOf(AbortSignal);
    controller.abort(reason);
    expect(fetchSignal!.aborted).toBe(true);
    expect(fetchSignal!.reason).toBe(reason);
    await expect(firstRead).rejects.toBe(reason);
    await expect(secondRead).rejects.toBe(reason);
  });

  it('detaches an aborted inflight read immediately before the aborted fetch settles without poisoning the cache', async () => {
    let rejectAborted!: (error: unknown) => void;
    let firstSignal: AbortSignal | undefined;
    fetch
      .mockImplementationOnce((_target: unknown, _cwd: unknown, options?: { signal?: AbortSignal }) => {
        firstSignal = options?.signal;
        return new Promise<PrMergeStatus>((_resolve, reject) => { rejectAborted = reject; });
      })
      .mockResolvedValueOnce({ ...response(), state: 'OPEN' });
    const controller = new AbortController();
    const reason = new Error('cancelled before settlement');
    const abortedRead = readGoalPullRequestStatus('/project', goal, controller.signal);
    controller.abort(reason);
    await expect(abortedRead).rejects.toBe(reason);
    expect(firstSignal?.aborted).toBe(true);

    expect(await at(1_000)).toMatchObject({ status: 'available', pullRequest: { state: 'OPEN' } });
    expect(fetch).toHaveBeenCalledTimes(2);

    rejectAborted(reason);
    await Promise.resolve();
    await Promise.resolve();
    expect(await at(2_000)).toMatchObject({ status: 'available', pullRequest: { state: 'OPEN' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not enter failure backoff after a cancelled read rejects', async () => {
    let rejectAborted!: (error: unknown) => void;
    fetch
      .mockImplementationOnce(() => new Promise<PrMergeStatus>((_resolve, reject) => { rejectAborted = reject; }))
      .mockResolvedValueOnce({ ...response(), state: 'OPEN' });
    const controller = new AbortController();
    const reason = new Error('cancelled and rejected');
    const abortedRead = readGoalPullRequestStatus('/project', goal, controller.signal);
    controller.abort(reason);
    await expect(abortedRead).rejects.toBe(reason);
    rejectAborted(reason);
    await Promise.resolve();
    await Promise.resolve();

    expect(await at(1_000)).toMatchObject({ status: 'available', pullRequest: { state: 'OPEN' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not extend an existing failure backoff when a refresh is cancelled', async () => {
    let rejectAbortedRefresh!: (error: unknown) => void;
    fetch
      .mockRejectedValueOnce(rateLimited())
      .mockImplementationOnce(() => new Promise<PrMergeStatus>((_resolve, reject) => { rejectAbortedRefresh = reject; }))
      .mockResolvedValueOnce({ ...response(), state: 'OPEN' });
    expect(await at(0)).toEqual({ status: 'unavailable' });
    now = 30_000;
    const controller = new AbortController();
    const reason = new Error('refresh cancelled');
    const cancelledRefresh = readGoalPullRequestStatus('/project', goal, controller.signal, { refresh: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    controller.abort(reason);
    await expect(cancelledRefresh).rejects.toBe(reason);
    rejectAbortedRefresh(reason);
    await Promise.resolve();
    await Promise.resolve();

    expect(await at(60_000)).toMatchObject({ status: 'available', pullRequest: { state: 'OPEN' } });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each(['resolve', 'reject', 'abort'] as const)('removes the caller abort listener on %s', async (outcome) => {
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, 'addEventListener');
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    if (outcome === 'resolve') {
      fetch.mockResolvedValueOnce({ ...response(), state: 'OPEN' });
      expect(await readGoalPullRequestStatus('/project', goal, controller.signal)).toMatchObject({ status: 'available' });
    } else if (outcome === 'reject') {
      fetch.mockRejectedValueOnce(rateLimited());
      expect(await readGoalPullRequestStatus('/project', goal, controller.signal)).toEqual({ status: 'unavailable' });
    } else {
      fetch.mockReturnValueOnce(new Promise<PrMergeStatus>(() => {}));
      const pending = readGoalPullRequestStatus('/project', goal, controller.signal);
      controller.abort(new Error('cancelled'));
      await expect(pending).rejects.toBe(controller.signal.reason);
    }
    const registered = addSpy.mock.calls.filter(([event]) => event === 'abort').map(([, listener]) => listener);
    expect(registered).toHaveLength(1);
    expect(removeSpy).toHaveBeenCalledWith('abort', registered[0]);
  });

  it('does not let an aborted concurrent refresh cancel or discard an earlier read', async () => {
    let resolveEarlier!: (value: PrMergeStatus) => void;
    let rejectRefresh!: (error: unknown) => void;
    let earlierSignal: AbortSignal | undefined;
    let refreshSignal: AbortSignal | undefined;
    fetch
      .mockImplementationOnce((_target: unknown, _cwd: unknown, options?: { signal?: AbortSignal }) => {
        earlierSignal = options?.signal;
        return new Promise<PrMergeStatus>((resolve) => { resolveEarlier = resolve; });
      })
      .mockImplementationOnce((_target: unknown, _cwd: unknown, options?: { signal?: AbortSignal }) => {
        refreshSignal = options?.signal;
        return new Promise<PrMergeStatus>((_resolve, reject) => { rejectRefresh = reject; });
      });

    const earlierController = new AbortController();
    const refreshController = new AbortController();
    const refreshReason = new Error('refresh cancelled');

    const earlierRead = readGoalPullRequestStatus('/project', goal, earlierController.signal);
    const refreshRead = readGoalPullRequestStatus('/project', goal, refreshController.signal, { refresh: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(earlierSignal).toBeInstanceOf(AbortSignal);
    expect(refreshSignal).toBeInstanceOf(AbortSignal);

    refreshController.abort(refreshReason);
    await expect(refreshRead).rejects.toBe(refreshReason);
    expect(earlierSignal!.aborted).toBe(false);
    expect(refreshSignal!.aborted).toBe(true);

    rejectRefresh(refreshReason);
    await Promise.resolve();
    await Promise.resolve();

    resolveEarlier({ ...response(), state: 'OPEN' });
    expect(await earlierRead).toMatchObject({ status: 'available', pullRequest: { state: 'OPEN' } });

    expect(await at(1_000)).toMatchObject({ status: 'available', pullRequest: { state: 'OPEN' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
