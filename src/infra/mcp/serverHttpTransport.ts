import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const DEFAULT_MCP_HTTP_MAX_SESSIONS = 100;
const DEFAULT_MCP_HTTP_SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MCP_HTTP_SESSION_SWEEP_INTERVAL_MS = 60 * 1000;

// MCP SDK が閉じたセッションへ返すものと同じ本文。クライアントは要求が処理されていないと判別して作り直せる。
const SESSION_NOT_FOUND_BODY = JSON.stringify({
  jsonrpc: '2.0',
  error: { code: -32001, message: 'Session not found' },
  id: null,
});

export interface TaktMcpHttpConnection {
  readonly url: string;
  readonly authorization: string;
  dispose(): Promise<void>;
}

export interface StartTaktMcpHttpConnectionOptions {
  readonly createServer: () => McpServer;
  readonly host: string;
  readonly port: number;
  readonly token?: string;
  readonly maxSessions?: number;
  readonly sessionIdleTtlMs?: number;
  readonly sessionSweepIntervalMs?: number;
  readonly now?: () => number;
}

interface TaktMcpHttpSession {
  readonly id: string;
  readonly server: McpServer;
  readonly transport: StreamableHTTPServerTransport;
  lastActivityAt: number;
  inFlightCount: number;
  closed: boolean;
  closePromise?: Promise<void>;
}

function assertPositiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

export async function startTaktMcpHttpConnection(
  options: StartTaktMcpHttpConnectionOptions,
): Promise<TaktMcpHttpConnection> {
  const maxSessions = assertPositiveInteger('maxSessions', options.maxSessions ?? DEFAULT_MCP_HTTP_MAX_SESSIONS);
  const sessionIdleTtlMs = assertPositiveInteger('sessionIdleTtlMs', options.sessionIdleTtlMs ?? DEFAULT_MCP_HTTP_SESSION_IDLE_TTL_MS);
  const defaultSweepIntervalMs = Math.min(DEFAULT_MCP_HTTP_SESSION_SWEEP_INTERVAL_MS, sessionIdleTtlMs);
  const sessionSweepIntervalMs = assertPositiveInteger('sessionSweepIntervalMs', options.sessionSweepIntervalMs ?? defaultSweepIntervalMs);
  const now = options.now ?? (() => Date.now());

  const authorization = `Bearer ${options.token ?? randomBytes(32).toString('hex')}`;
  const expected = Buffer.from(authorization);
  const sessions = new Map<string, TaktMcpHttpSession>();
  const pendingCloses = new Set<Promise<void>>();
  let active = true;

  const trackClose = (promise: Promise<void>): Promise<void> => {
    pendingCloses.add(promise);
    const cleanup = (): void => { pendingCloses.delete(promise); };
    promise.then(cleanup, cleanup);
    return promise;
  };

  const touchSession = (session: TaktMcpHttpSession): void => {
    session.lastActivityAt = now();
    if (sessions.get(session.id) === session) {
      sessions.delete(session.id);
      sessions.set(session.id, session);
    }
  };

  const closeSession = (session: TaktMcpHttpSession): Promise<void> => {
    session.closed = true;
    if (sessions.get(session.id) === session) {
      sessions.delete(session.id);
    }
    if (session.closePromise !== undefined) {
      return session.closePromise;
    }
    const promise = (async () => {
      try { await session.server.close(); }
      finally { await session.transport.close(); }
    })();
    session.closePromise = promise;
    return trackClose(promise);
  };

  const collectExpiredIdleSessions = (currentTime: number): TaktMcpHttpSession[] => {
    const expired: TaktMcpHttpSession[] = [];
    for (const [id, session] of sessions) {
      if (session.inFlightCount === 0 && currentTime - session.lastActivityAt >= sessionIdleTtlMs) {
        sessions.delete(id);
        expired.push(session);
      }
    }
    return expired;
  };

  const evictOldestIdleSession = (): TaktMcpHttpSession | undefined => {
    for (const [id, session] of sessions) {
      if (session.inFlightCount === 0) {
        sessions.delete(id);
        return session;
      }
    }
    return undefined;
  };

  let sweepTimer: ReturnType<typeof setInterval> | undefined = setInterval(() => {
    if (!active) return;
    for (const session of collectExpiredIdleSessions(now())) {
      void closeSession(session).catch(() => {});
    }
  }, sessionSweepIntervalMs);
  sweepTimer.unref();

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (!active || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      req.resume(); res.writeHead(403); res.end(); return;
    }
    if (req.url !== '/') { req.resume(); res.writeHead(404); res.end(); return; }
    const sessionId = req.headers['mcp-session-id'];
    if (sessionId !== undefined) {
      const session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
      if (session === undefined) {
        req.resume();
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(SESSION_NOT_FOUND_BODY);
        return;
      }
      session.inFlightCount += 1;
      touchSession(session);
      try {
        await session.transport.handleRequest(req, res);
      } finally {
        session.inFlightCount -= 1;
        if (session.closed || !active) {
          await closeSession(session);
        } else if (sessions.get(session.id) === session) {
          touchSession(session);
        }
      }
      return;
    }
    if (req.method !== 'POST') { req.resume(); res.writeHead(400); res.end(); return; }
    const id = randomUUID();
    if (sessions.has(id)) { req.resume(); res.writeHead(409); res.end(); return; }
    const evicted = collectExpiredIdleSessions(now());
    while (sessions.size >= maxSessions) {
      const victim = evictOldestIdleSession();
      if (victim === undefined) break;
      evicted.push(victim);
    }
    if (sessions.size >= maxSessions) {
      for (const target of evicted) {
        void closeSession(target).catch(() => {});
      }
      req.resume(); res.writeHead(503); res.end(); return;
    }
    const markClosed = (): void => {
      session.closed = true;
      if (sessions.get(id) === session) {
        sessions.delete(id);
      }
    };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      enableJsonResponse: true,
      onsessionclosed: markClosed,
    });
    const server = options.createServer();
    const session: TaktMcpHttpSession = {
      id,
      server,
      transport,
      lastActivityAt: now(),
      inFlightCount: 1,
      closed: false,
    };
    transport.onclose = markClosed;
    sessions.set(id, session);
    if (evicted.length > 0) {
      await Promise.allSettled(evicted.map(closeSession));
    }
    let connected = false;
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
      connected = transport.sessionId !== undefined;
    } finally {
      session.inFlightCount -= 1;
      if (!connected || !active || session.closed) {
        await closeSession(session);
      } else if (sessions.get(id) === session) {
        touchSession(session);
      }
    }
  };
  const listener = createHttpServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      // SDK や通信例外に含まれ得る認証情報を応答へ渡さない。
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  const dispose = async (): Promise<void> => {
    active = false;
    if (sweepTimer !== undefined) {
      clearInterval(sweepTimer);
      sweepTimer = undefined;
    }
    const closing = [...sessions.values()].map(closeSession);
    sessions.clear();
    const tracked = [...new Set([...pendingCloses, ...closing])];
    listener.closeAllConnections();
    const results = await Promise.allSettled(tracked);
    const closed = await Promise.allSettled([new Promise<void>((resolve, reject) => {
      if (!listener.listening) { resolve(); return; }
      listener.close((error) => error ? reject(error) : resolve());
    })]);
    const failures = [...results, ...closed].filter((result) => result.status === 'rejected');
    if (failures.length > 0) throw new AggregateError(failures.map((result) => result.reason), 'Takt MCP HTTP cleanup failed');
  };
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(options.port, options.host, () => { listener.removeListener('error', reject); resolve(); });
    });
    const address = listener.address();
    if (address === null || typeof address === 'string') throw new Error('Takt MCP HTTP endpoint has no TCP address');
    return { url: `http://${options.host}:${address.port}/`, authorization, dispose };
  } catch (error) {
    try { await dispose(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Takt MCP HTTP startup and cleanup failed'); }
    throw error;
  }
}
