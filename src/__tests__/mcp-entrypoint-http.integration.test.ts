import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTaktMcpServer } from '../app/mcp/server.js';
import type { StartTaktMcpHttpConnectionOptions, TaktMcpHttpConnection } from '../infra/mcp/serverHttpTransport.js';
import { startTaktMcpHttpConnection } from '../infra/mcp/serverHttpTransport.js';
import { firstTextContent } from './helpers/mcp-content.js';

describe('takt-mcp HTTP transport integration', () => {
  let cwd: string;
  let connection: TaktMcpHttpConnection | undefined;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'takt-mcp-http-'));
    mkdirSync(join(cwd, '.takt'), { recursive: true });
    writeFileSync(join(cwd, '.takt', 'config.yaml'), 'branch_name_strategy: romaji\nprovider: mock\n', 'utf-8');
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (connection !== undefined) await connection.dispose();
    connection = undefined;
    rmSync(cwd, { recursive: true, force: true });
  });

  async function serve(): Promise<TaktMcpHttpConnection> {
    connection = await startTaktMcpHttpConnection({
      createServer: () => createTaktMcpServer({}, { toolSet: 'all', allowedProjectRoot: cwd }),
      host: '127.0.0.1', port: 0,
    });
    return connection;
  }

  async function clientFor(target: TaktMcpHttpConnection, headers: Record<string, string> = { authorization: target.authorization }): Promise<Client> {
    const client = new Client({ name: 'takt-mcp-http-test', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(target.url), { requestInit: { headers } });
    await client.connect(transport);
    return client;
  }

  it('Given the HTTP server, When a loopback client lists tasks, Then a persistent listener on 127.0.0.1 answers the MCP protocol', async () => {
    const target = await serve();
    expect(new URL(target.url).hostname).toBe('127.0.0.1');
    expect(target.authorization).toMatch(/^Bearer [0-9a-f]{64}$/u);

    const client = await clientFor(target);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['takt_list_tasks']));
      const result = await client.callTool({ name: 'takt_list_tasks', arguments: { cwd } });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content)).tasks).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('Given an established connection, When the same client calls a tool repeatedly, Then it reuses the connection and each call is answered', async () => {
    const target = await serve();
    const client = await clientFor(target);
    try {
      const first = await client.callTool({ name: 'takt_list_tasks', arguments: { cwd } });
      expect(first.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(first.content)).tasks).toEqual([]);

      const second = await client.callTool({ name: 'takt_enqueue_task', arguments: {
        cwd, task: 'reuse through http', workflow: 'default', autoPr: false,
      } });
      expect(second.isError, firstTextContent(second.content)).toBeUndefined();

      const third = await client.callTool({ name: 'takt_list_tasks', arguments: { cwd } });
      expect(third.isError).toBeUndefined();
      expect(JSON.parse(firstTextContent(third.content)).tasks).toHaveLength(1);
    } finally {
      await client.close();
    }
  });

  it('Given two clients on the same listener, When one closes, Then the other keeps serving a resident session', async () => {
    const target = await serve();
    const first = await clientFor(target);
    const second = await clientFor(target);
    try {
      expect((await first.listTools()).tools.map((tool) => tool.name)).toContain('takt_list_tasks');
      expect((await second.listTools()).tools.map((tool) => tool.name)).toContain('takt_list_tasks');

      const enqueued = await first.callTool({ name: 'takt_enqueue_task', arguments: {
        cwd, task: 'enqueue through http', workflow: 'default', autoPr: false,
      } });
      expect(enqueued.isError, firstTextContent(enqueued.content)).toBeUndefined();
    } finally {
      await second.close();
    }
    const afterPeerClose = await first.callTool({ name: 'takt_list_tasks', arguments: { cwd } });
    expect(afterPeerClose.isError).toBeUndefined();
    expect(JSON.parse(firstTextContent(afterPeerClose.content)).tasks).toHaveLength(1);
    await first.close();
  });

  it('Given the loopback listener, When a request lacks or misstates the bearer token, Then it is rejected with 403', async () => {
    const target = await serve();

    const missing = await fetch(target.url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(missing.status).toBe(403);

    const wrong = await fetch(target.url, { method: 'POST', headers: {
      'content-type': 'application/json', authorization: 'Bearer ' + '0'.repeat(64),
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(wrong.status).toBe(403);
  });

  it('Given the loopback listener, When a request targets a path other than the root, Then it is rejected with 404', async () => {
    const target = await serve();
    const other = new URL('other', target.url);
    const response = await fetch(other, { method: 'POST', headers: {
      'content-type': 'application/json', authorization: target.authorization,
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(response.status).toBe(404);
  });

  it('Given a disposed server, When a client retries, Then the listener is closed so the connection is refused or the call fails', async () => {
    const target = await serve();
    const client = await clientFor(target);
    await client.close();
    await target.dispose();
    connection = undefined;
    await expect(fetch(target.url, { method: 'POST', headers: {
      'content-type': 'application/json', authorization: target.authorization,
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).rejects.toThrow();
  });

  describe('session limits, idle TTL, and sweep lifecycle', () => {
    interface TrackedServer {
      readonly server: McpServer;
      readonly getCloseCount: () => number;
    }

    function createTrackedServer(
      configure?: (server: McpServer) => void,
      options?: { failClose?: boolean; failConnect?: boolean },
    ): TrackedServer {
      const server = new McpServer({ name: 'takt-mcp-http-limit-test', version: '1' });
      configure?.(server);
      let closeCount = 0;
      const originalClose = server.close.bind(server);
      server.close = async () => {
        closeCount += 1;
        await originalClose();
        if (options?.failClose === true) {
          throw new Error('simulated server close failure');
        }
      };
      if (options?.failConnect === true) {
        server.connect = async () => {
          throw new Error('simulated server connect failure');
        };
      }
      return { server, getCloseCount: () => closeCount };
    }

    async function postInitialize(target: TaktMcpHttpConnection): Promise<{ status: number; sessionId: string | null }> {
      const response = await fetch(target.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: target.authorization,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'limit-test', version: '1' },
          },
        }),
      });
      await response.text();
      return { status: response.status, sessionId: response.headers.get('mcp-session-id') };
    }

    async function postPing(target: TaktMcpHttpConnection, sessionId: string): Promise<number> {
      const response = await fetch(target.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: target.authorization,
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      await response.text();
      return response.status;
    }

    async function deleteSession(target: TaktMcpHttpConnection, sessionId: string): Promise<number> {
      const response = await fetch(target.url, {
        method: 'DELETE',
        headers: {
          authorization: target.authorization,
          'mcp-session-id': sessionId,
        },
      });
      await response.text();
      return response.status;
    }

    async function serveWithLimits(
      overrides: Partial<StartTaktMcpHttpConnectionOptions> & Record<string, unknown>,
    ): Promise<TaktMcpHttpConnection> {
      connection = await startTaktMcpHttpConnection({
        createServer: () => createTrackedServer().server,
        host: '127.0.0.1',
        port: 0,
        ...overrides,
      } as StartTaktMcpHttpConnectionOptions);
      return connection;
    }

    it('evicts the least-recently-used idle session and closes it when maxSessions is exceeded', async () => {
      const tracked: TrackedServer[] = [];
      let currentTime = 1_000;
      const target = await serveWithLimits({
        createServer: () => {
          const entry = createTrackedServer();
          tracked.push(entry);
          return entry.server;
        },
        maxSessions: 2,
        sessionIdleTtlMs: 60_000,
        sessionSweepIntervalMs: 60_000,
        now: () => currentTime,
      });

      const s1 = await postInitialize(target);
      currentTime += 10;
      const s2 = await postInitialize(target);
      expect(s1.status).toBe(200);
      expect(s2.status).toBe(200);

      // Touch s1 so s2 becomes the least-recently-used session.
      currentTime += 10;
      expect(await postPing(target, s1.sessionId!)).toBe(200);

      currentTime += 10;
      const s3 = await postInitialize(target);
      expect(s3.status).toBe(200);

      expect(tracked[1]!.getCloseCount()).toBe(1);
      expect(tracked[0]!.getCloseCount()).toBe(0);
      expect(tracked[2]!.getCloseCount()).toBe(0);
      expect(await postPing(target, s2.sessionId!)).toBe(404);
      expect(await postPing(target, s1.sessionId!)).toBe(200);
      expect(await postPing(target, s3.sessionId!)).toBe(200);
    });

    it('reclaims idle sessions after sessionIdleTtlMs on deterministic sweep', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const tracked: TrackedServer[] = [];
      let currentTime = 10_000;
      const target = await serveWithLimits({
        createServer: () => {
          const entry = createTrackedServer();
          tracked.push(entry);
          return entry.server;
        },
        maxSessions: 10,
        sessionIdleTtlMs: 1_000,
        sessionSweepIntervalMs: 250,
        now: () => currentTime,
      });

      const s1 = await postInitialize(target);
      expect(s1.status).toBe(200);
      expect(tracked[0]!.getCloseCount()).toBe(0);

      currentTime += 1_000;
      await vi.advanceTimersByTimeAsync(250);

      expect(tracked[0]!.getCloseCount()).toBe(1);
      expect(await postPing(target, s1.sessionId!)).toBe(404);
    });

    it('answers a request on an expired session with 404 and a JSON-RPC session-not-found error so clients can tell the request was not processed', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      let currentTime = 10_000;
      const target = await serveWithLimits({
        maxSessions: 10,
        sessionIdleTtlMs: 1_000,
        sessionSweepIntervalMs: 250,
        now: () => currentTime,
      });
      const s1 = await postInitialize(target);
      currentTime += 1_000;
      await vi.advanceTimersByTimeAsync(250);

      const response = await fetch(target.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: target.authorization,
          'mcp-session-id': s1.sessionId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'any', arguments: {} } }),
      });

      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toMatch(/^application\/json/u);
      expect(await response.json()).toEqual({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Session not found' },
        id: null,
      });
    });

    it('protects in-flight tool execution from TTL sweep and LRU eviction, then reclaims after completion', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const tracked: TrackedServer[] = [];
      let currentTime = 20_000;
      let startedTool!: () => void;
      const toolStarted = new Promise<void>((resolve) => { startedTool = resolve; });
      let releaseTool!: () => void;
      const toolReleased = new Promise<void>((resolve) => { releaseTool = resolve; });

      const target = await serveWithLimits({
        createServer: () => {
          const entry = createTrackedServer((server) => {
            server.registerTool('slow_tool', { title: 'Slow tool', description: 'Blocks until released' }, async () => {
              startedTool();
              await toolReleased;
              return { content: [{ type: 'text', text: 'done' }] };
            });
          });
          tracked.push(entry);
          return entry.server;
        },
        maxSessions: 2,
        sessionIdleTtlMs: 1_000,
        sessionSweepIntervalMs: 250,
        now: () => currentTime,
      });

      const s1 = await postInitialize(target);
      currentTime += 10;
      const s2 = await postInitialize(target);
      expect(s1.status).toBe(200);
      expect(s2.status).toBe(200);

      // Start an in-flight tool call on s1.
      const toolCallPromise = fetch(target.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: target.authorization,
          'mcp-session-id': s1.sessionId!,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'slow_tool', arguments: {} },
        }),
      });
      await toolStarted;

      // Advance past TTL and sweep: s1 (in-flight) stays alive, s2 (idle) is reclaimed.
      currentTime += 1_500;
      await vi.advanceTimersByTimeAsync(250);
      expect(tracked[0]!.getCloseCount()).toBe(0);
      expect(tracked[1]!.getCloseCount()).toBe(1);

      // Re-fill capacity with idle s3, then initialize s4: idle s3 is evicted while in-flight s1 stays protected.
      currentTime += 10;
      const s3 = await postInitialize(target);
      expect(s3.status).toBe(200);
      currentTime += 10;
      const s4 = await postInitialize(target);
      expect(s4.status).toBe(200);
      expect(tracked[0]!.getCloseCount()).toBe(0);
      expect(tracked[2]!.getCloseCount()).toBe(1);

      // Release tool call; s1 completes normally and refreshes lastActivityAt.
      releaseTool();
      const toolRes = await toolCallPromise;
      expect(toolRes.status).toBe(200);
      expect(await toolRes.text()).toContain('done');

      // Once idle past TTL, s1 is reclaimed by sweep.
      currentTime += 1_000;
      await vi.advanceTimersByTimeAsync(250);
      expect(tracked[0]!.getCloseCount()).toBe(1);
      expect(await postPing(target, s1.sessionId!)).toBe(404);
    });

    it('protects an open SSE GET stream and returns 503 when all sessions are in-flight at maxSessions', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const tracked: TrackedServer[] = [];
      let currentTime = 30_000;
      const target = await serveWithLimits({
        createServer: () => {
          const entry = createTrackedServer();
          tracked.push(entry);
          return entry.server;
        },
        maxSessions: 1,
        sessionIdleTtlMs: 1_000,
        sessionSweepIntervalMs: 250,
        now: () => currentTime,
      });

      const s1 = await postInitialize(target);
      expect(s1.status).toBe(200);

      const sseController = new AbortController();
      const sseResponse = await fetch(target.url, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          authorization: target.authorization,
          'mcp-session-id': s1.sessionId!,
        },
        signal: sseController.signal,
      });
      expect(sseResponse.status).toBe(200);

      // Sweep past TTL must not close the active SSE session.
      currentTime += 1_500;
      await vi.advanceTimersByTimeAsync(250);
      expect(tracked[0]!.getCloseCount()).toBe(0);

      // New initialize while all maxSessions slots are in-flight must return 503.
      const rejected = await postInitialize(target);
      expect(rejected.status).toBe(503);
      expect(tracked).toHaveLength(1);

      // Close SSE stream, let the server observe disconnect, then TTL sweep reclaims s1.
      sseController.abort();
      await sseResponse.body?.cancel().catch(() => {});
      await vi.waitFor(async () => {
        currentTime += 1_000;
        await vi.advanceTimersByTimeAsync(250);
        expect(tracked[0]!.getCloseCount()).toBe(1);
      });
      expect(await postPing(target, s1.sessionId!)).toBe(404);
    });

    it('returns 404 after DELETE and closes the session server exactly once even after dispose', async () => {
      const tracked: TrackedServer[] = [];
      const target = await serveWithLimits({
        createServer: () => {
          const entry = createTrackedServer();
          tracked.push(entry);
          return entry.server;
        },
        maxSessions: 5,
        sessionIdleTtlMs: 60_000,
        sessionSweepIntervalMs: 60_000,
      });

      const s1 = await postInitialize(target);
      expect(s1.status).toBe(200);
      expect(await deleteSession(target, s1.sessionId!)).toBe(200);
      expect(tracked[0]!.getCloseCount()).toBe(1);
      expect(await postPing(target, s1.sessionId!)).toBe(404);

      await target.dispose();
      connection = undefined;
      expect(tracked[0]!.getCloseCount()).toBe(1);
    });

    it('closes all remaining sessions once and clears the sweep timer on dispose', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const tracked: TrackedServer[] = [];
      const target = await serveWithLimits({
        createServer: () => {
          const entry = createTrackedServer();
          tracked.push(entry);
          return entry.server;
        },
        maxSessions: 5,
        sessionIdleTtlMs: 60_000,
        sessionSweepIntervalMs: 250,
      });

      await postInitialize(target);
      await postInitialize(target);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      await target.dispose();
      connection = undefined;
      expect(vi.getTimerCount()).toBe(0);
      expect(tracked[0]!.getCloseCount()).toBe(1);
      expect(tracked[1]!.getCloseCount()).toBe(1);
    });

    it.each([
      { field: 'maxSessions', value: 0 },
      { field: 'maxSessions', value: -1 },
      { field: 'maxSessions', value: 1.5 },
      { field: 'maxSessions', value: Number.NaN },
      { field: 'maxSessions', value: Number.POSITIVE_INFINITY },
      { field: 'sessionIdleTtlMs', value: 0 },
      { field: 'sessionIdleTtlMs', value: -10 },
      { field: 'sessionIdleTtlMs', value: 1.5 },
      { field: 'sessionIdleTtlMs', value: Number.NaN },
      { field: 'sessionIdleTtlMs', value: Number.POSITIVE_INFINITY },
      { field: 'sessionSweepIntervalMs', value: 0 },
      { field: 'sessionSweepIntervalMs', value: -5 },
      { field: 'sessionSweepIntervalMs', value: 0.5 },
      { field: 'sessionSweepIntervalMs', value: Number.NaN },
      { field: 'sessionSweepIntervalMs', value: Number.POSITIVE_INFINITY },
    ])('rejects invalid $field=$value before listening', async ({ field, value }) => {
      await expect(serveWithLimits({ [field]: value })).rejects.toThrow(RangeError);
      connection = undefined;
    });

    it('cleans up an orphaned session without consuming a slot when server.connect rejects during initialize', async () => {
      const tracked: TrackedServer[] = [];
      let shouldFailConnect = true;
      const target = await serveWithLimits({
        createServer: () => {
          const entry = createTrackedServer(undefined, { failConnect: shouldFailConnect });
          shouldFailConnect = false;
          tracked.push(entry);
          return entry.server;
        },
        maxSessions: 1,
        sessionIdleTtlMs: 60_000,
        sessionSweepIntervalMs: 60_000,
      });

      const failed = await postInitialize(target);
      expect(failed.status).toBe(500);
      expect(tracked[0]!.getCloseCount()).toBe(1);

      const succeeded = await postInitialize(target);
      expect(succeeded.status).toBe(200);
      expect(await postPing(target, succeeded.sessionId!)).toBe(200);
    });

    it('cleans up an uninitialized session without consuming a slot when transport.sessionId remains undefined', async () => {
      const tracked: TrackedServer[] = [];
      const target = await serveWithLimits({
        createServer: () => {
          const entry = createTrackedServer();
          tracked.push(entry);
          return entry.server;
        },
        maxSessions: 1,
        sessionIdleTtlMs: 60_000,
        sessionSweepIntervalMs: 60_000,
      });

      const nonInitRes = await fetch(target.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: target.authorization,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      await nonInitRes.text();
      expect(nonInitRes.status).toBeGreaterThanOrEqual(400);
      expect(tracked[0]!.getCloseCount()).toBe(1);

      const succeeded = await postInitialize(target);
      expect(succeeded.status).toBe(200);
      expect(await postPing(target, succeeded.sessionId!)).toBe(200);
    });

    it('keeps a periodically polled session alive past initial TTL and reclaims it once polling stops', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const tracked: TrackedServer[] = [];
      let currentTime = 40_000;
      const target = await serveWithLimits({
        createServer: () => {
          const entry = createTrackedServer();
          tracked.push(entry);
          return entry.server;
        },
        maxSessions: 5,
        sessionIdleTtlMs: 1_000,
        sessionSweepIntervalMs: 250,
        now: () => currentTime,
      });

      const s1 = await postInitialize(target);
      expect(s1.status).toBe(200);

      for (let i = 0; i < 3; i += 1) {
        currentTime += 600;
        expect(await postPing(target, s1.sessionId!)).toBe(200);
        await vi.advanceTimersByTimeAsync(250);
        expect(tracked[0]!.getCloseCount()).toBe(0);
      }

      currentTime += 1_000;
      await vi.advanceTimersByTimeAsync(250);
      expect(tracked[0]!.getCloseCount()).toBe(1);
      expect(await postPing(target, s1.sessionId!)).toBe(404);
    });

    it('does not emit unhandledRejection when server.close rejects during sweep or 503 eviction', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        const tracked: TrackedServer[] = [];
        let currentTime = 50_000;
        const target = await serveWithLimits({
          createServer: () => {
            const entry = createTrackedServer(undefined, { failClose: true });
            tracked.push(entry);
            return entry.server;
          },
          maxSessions: 2,
          sessionIdleTtlMs: 1_000,
          sessionSweepIntervalMs: 250,
          now: () => currentTime,
        });

        // 1. Sweep path with rejecting close().
        const s1 = await postInitialize(target);
        expect(s1.status).toBe(200);
        currentTime += 1_000;
        await vi.advanceTimersByTimeAsync(250);
        expect(tracked[0]!.getCloseCount()).toBe(1);

        // 2. 503 path when an expired idle session is collected alongside in-flight sessions.
        const s2 = await postInitialize(target);
        expect(s2.status).toBe(200);
        const sse1 = new AbortController();
        const sseRes1 = await fetch(target.url, {
          method: 'GET',
          headers: { accept: 'text/event-stream', authorization: target.authorization, 'mcp-session-id': s2.sessionId! },
          signal: sse1.signal,
        });
        expect(sseRes1.status).toBe(200);

        const s3 = await postInitialize(target);
        expect(s3.status).toBe(200);
        const sse2 = new AbortController();
        const sseRes2 = await fetch(target.url, {
          method: 'GET',
          headers: { accept: 'text/event-stream', authorization: target.authorization, 'mcp-session-id': s3.sessionId! },
          signal: sse2.signal,
        });
        expect(sseRes2.status).toBe(200);

        const rejected = await postInitialize(target);
        expect(rejected.status).toBe(503);

        sse1.abort();
        sse2.abort();
        await sseRes1.body?.cancel().catch(() => {});
        await sseRes2.body?.cancel().catch(() => {});

        // Flush microtasks so any unhandled rejection would surface.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).toEqual([]);

        await expect(target.dispose()).rejects.toThrow(AggregateError);
        connection = undefined;
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });
});
