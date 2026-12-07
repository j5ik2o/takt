import { TurnToolScope } from '../daemonTurn/toolScope.js';
import { createHash } from 'node:crypto';
import { invalidateGlobalConfigCache } from '../../infra/config/global/globalConfig.js';
import { createWorkspaceManagerContext } from './startupResolution.js';
import { conversationId } from '../../infra/conversations/identity.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { createManagerConversationPlan } from './conversationPlan.js';
import { connectManagerMcp } from './managerMcp.js';
import { getManagerOutputSchema } from './turnResponse.js';
import { createManagerTurnExecutor, type ManagerTurnInput } from './turnExecutor.js';
import type { ProviderType } from '../../infra/providers/types.js';
import type { AssistantCliOverrides } from '../../core/config/provider-resolution.js';
import type { ConversationDisplayAssignment } from './conversationPort.js';
import { CODEX_SESSION_CONTRACT } from '../../shared/codex-session-contract.js';
import { closeOpenCodeWorkspaceServers } from '../../infra/opencode/server-pool.js';

type ManagerTurnOutput = Awaited<ReturnType<ReturnType<typeof createManagerTurnExecutor>['execute']>>;
type ConversationTurnOutput = Omit<ManagerTurnOutput, 'summary'> & {
  summary: (NonNullable<ManagerTurnOutput['summary']> & { managerId?: string; replacesRevision?: number }) | null;
};

export interface PreparedConversationRuntime {
  provider: ProviderType;
  model: string | null;
  language: 'ja' | 'en';
  contextKey: string;
  executor: {
    execute(input: ManagerTurnInput): Promise<ConversationTurnOutput>;
  };
  release?(): Promise<void>;
}
export interface ConversationRuntime {
  resolve(assignment: ConversationDisplayAssignment, signal: AbortSignal, agentOverrides?: AssistantCliOverrides): Promise<PreparedConversationRuntime>;
  close(): Promise<void>;
}

type RuntimeEntry = PreparedConversationRuntime & { dispose(): Promise<void> };
type PendingResolution = { contextKey: string; promise: Promise<RuntimeEntry> };

export function createConversationRuntime(configDirectory: string): ConversationRuntime {
  const entries = new Map<string, RuntimeEntry>();
  const pending = new Map<string, PendingResolution>();
  let closed = false;
  // close() の後に準備が終わった接続は entries に載らず、誰にも破棄されない。
  const assertOpen = (): void => { if (closed) throw new Error('Conversation runtime is closed'); };
  return {
    async resolve(assignment, signal, agentOverrides) {
      if (assignment.kind === 'daemon') throw new Error('Director runtime is required for daemon conversations');
      const identity: ConversationAssignment = assignment.kind === 'workspace'
        ? { kind: 'workspace', workspaceId: assignment.workspaceId }
        : { kind: 'repository', repositoryDirectory: assignment.repositoryDirectory };
      const cwd = assignment.kind === 'repository' ? assignment.repositoryDirectory
        : createWorkspaceManagerContext({ id: assignment.workspaceId, name: assignment.name, repositoryDirectories: assignment.repositoryDirectories }, configDirectory).cwd;
      invalidateGlobalConfigCache();
      const plan = createManagerConversationPlan(cwd, { ...agentOverrides,
        ...(assignment.kind === 'workspace' ? { repositoryDirectories: assignment.repositoryDirectories } : {}),
      });
      const contextKey = createHash('sha256').update(JSON.stringify({
        provider: plan.ctx.providerType, model: plan.ctx.model, options: plan.ctx.providerOptions,
        mcp: plan.ctx.mcpServers, prompt: plan.strategy.systemPrompt, assignment,
        language: plan.ctx.lang,
        aiReviewPermissions: plan.ctx.aiReviewPermissions,
        ...(plan.ctx.providerType === 'codex' ? { sessionContract: CODEX_SESSION_CONTRACT } : {}),
      })).digest('hex');
      const id = conversationId(identity);
      const prepareEntry = async (existing: RuntimeEntry | undefined): Promise<RuntimeEntry> => {
        if (existing !== undefined) {
          entries.delete(id);
          await existing.dispose();
          assertOpen();
        }
        const turnScope = new TurnToolScope();
        let activeTurn: { patrol: boolean; signal: AbortSignal; requestDaemon: ManagerTurnInput['requestDaemon'];
          directorRegistration?: ManagerTurnInput['directorRegistration'] } | undefined;
        const mcp = await connectManagerMcp(cwd, identity, plan.ctx.mcpServers, {
          turnScope,
          requestDaemon: (request) => {
            if (activeTurn?.requestDaemon === undefined || activeTurn.signal.aborted) throw new Error('Active daemon turn required');
            return activeTurn.requestDaemon(request);
          },
          conversationTurn: () => activeTurn === undefined || activeTurn.signal.aborted ? undefined
            : { patrol: activeTurn.patrol, ...(activeTurn.directorRegistration === undefined ? {} : { directorRegistration: activeTurn.directorRegistration }) },
        });
        try {
          assertOpen();
          await plan.ctx.provider.preflight?.({
            cwd, abortSignal: signal, model: plan.ctx.model, providerOptions: plan.ctx.providerOptions,
            permissionMode: 'full', mcpServers: mcp.servers, outputSchema: getManagerOutputSchema(plan.ctx.providerType),
            aiReviewPermissions: plan.ctx.aiReviewPermissions,
          });
          assertOpen();
          const executor = createManagerTurnExecutor(cwd, { ...plan, ctx: { ...plan.ctx, mcpServers: mcp.servers } });
          const entry: RuntimeEntry = { provider: plan.ctx.providerType, model: plan.ctx.model ?? null, language: plan.ctx.lang,
            contextKey, executor: { async execute(turn: Parameters<typeof executor.execute>[0]) {
              turnScope.begin(turn.abortSignal, turn.operationId);
              activeTurn = { patrol: turn.patrol === true, signal: turn.abortSignal, requestDaemon: turn.requestDaemon,
                ...(turn.directorRegistration === undefined ? {} : { directorRegistration: turn.directorRegistration }) };
              try { return await executor.execute(turn); }
              finally { await turnScope.end(); activeTurn = undefined; }
            } }, async dispose() {
              const results = await Promise.allSettled([
                mcp.dispose(),
                ...(plan.ctx.providerType === 'opencode' ? [closeOpenCodeWorkspaceServers(id)] : []),
              ]);
              const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
              if (errors.length > 0) throw new AggregateError(errors, 'Manager runtime cleanup failed');
            } };
          entries.set(id, entry);
          return entry;
        } catch (error) { await mcp.dispose(); throw error; }
      };
      // 同じ id の準備を並行に走らせると、後から entries に載せた方が先の接続を上書きし、上書きされた接続は誰にも破棄されない。
      while (true) {
        assertOpen();
        const inflight = pending.get(id);
        if (inflight !== undefined) {
          if (inflight.contextKey === contextKey) return await inflight.promise;
          await inflight.promise.catch(() => undefined);
          continue;
        }
        const existing = entries.get(id);
        if (existing?.contextKey === contextKey) return existing;
        const record: PendingResolution = { contextKey, promise: prepareEntry(existing) };
        pending.set(id, record);
        try { return await record.promise; }
        finally { if (pending.get(id) === record) pending.delete(id); }
      }
    },
    async close() {
      closed = true;
      const results = await Promise.allSettled([...entries.values()].map((entry) => entry.dispose()));
      entries.clear();
      const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (errors.length > 0) throw new AggregateError(errors, 'Conversation runtime cleanup failed');
    },
  };
}
