import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * takt-mcp の許可範囲の関所（docs/design/mcp-scope-family.md、PR-1）。
 *
 * 承認の実体と発行関数はこのモジュールに閉じる。発行したオブジェクトと属性は
 * WeakMap にだけ登録し、読み手は現在の要求・有効期間・種別・用途を照合してから
 * でなければ I/O を始めない。
 */

export type Kind = 'ledger' | 'question' | 'questionStore' | 'workflow' | 'config' | 'project' | 'proposal';

declare const approvalBrand: unique symbol;
declare const checkedCwdBrand: unique symbol;

export interface Approved<K extends Kind> {
  readonly [approvalBrand]: K;
}

/** 関所が起動根と cwd の照合を済ませた文字列。生の文字列とは型で区別する。 */
export type CheckedCwd = string & { readonly [checkedCwdBrand]: 'CheckedCwd' };

export const APPROVAL_PURPOSE_LIST = 'list';
export const APPROVAL_PURPOSE_GET = 'get';
export const APPROVAL_PURPOSE_MUTATE = 'mutate';

export type ApprovalPurpose =
  | typeof APPROVAL_PURPOSE_LIST
  | typeof APPROVAL_PURPOSE_GET
  | typeof APPROVAL_PURPOSE_MUTATE;

/** 登録名から用途を決める。列挙は list、取得は get、それ以外は変更として扱う。 */
export function approvalPurposeForTool(name: string): ApprovalPurpose {
  if (name.startsWith('takt_list_')) return APPROVAL_PURPOSE_LIST;
  if (name.startsWith('takt_get_')) return APPROVAL_PURPOSE_GET;
  return APPROVAL_PURPOSE_MUTATE;
}

/** 登録名から対象種別を決める。台帳そのものの承認は台帳を読む入口だけが発行する。 */
export function approvalKindForTool(name: string): Kind {
  if (name.includes('proposal')) return 'proposal';
  if (name.includes('workflow')) return 'workflow';
  if (name.includes('runtime_assignments')) return 'config';
  if (name.includes('question') || name.includes('inquir')) return 'question';
  return 'project';
}

export interface ApprovalEvent<K extends Kind = Kind> {
  readonly requestId: string;
  readonly tool: string;
  readonly kind: K;
  readonly purpose: string;
  readonly target: Approved<K>;
}

export type ObserveApproval = <K extends Kind>(event: {
  requestId: string;
  tool: string;
  kind: K;
  purpose: string;
  target: Approved<K>;
}) => void;

export interface LedgerApprovalTarget {
  readonly globalConfigDirectory: string;
  readonly workspaceId: string;
}

export interface WorkflowApprovalTarget {
  readonly cwd: CheckedCwd;
  readonly allowedProjectRoot: CheckedCwd;
  readonly globalConfigDirectory: string;
}

export interface ConfigApprovalTarget {
  readonly cwd: CheckedCwd;
  readonly allowedProjectRoot: CheckedCwd;
  readonly globalConfigDirectory: string;
}

export interface ApprovalTargetMap {
  readonly ledger: LedgerApprovalTarget;
  readonly workflow: WorkflowApprovalTarget;
  readonly config: ConfigApprovalTarget;
  readonly question: undefined;
  readonly questionStore: undefined;
  readonly project: undefined;
  readonly proposal: undefined;
}

export type ApprovalTarget =
  | LedgerApprovalTarget
  | WorkflowApprovalTarget
  | ConfigApprovalTarget;

export function brandCheckedCwd(cwd: string): CheckedCwd {
  return cwd as CheckedCwd;
}

interface ApprovalEntry {
  readonly requestId: string;
  readonly kind: Kind;
  readonly purpose: string;
  readonly target?: ApprovalTarget;
  readonly context: RequestContext;
}

interface RequestContext {
  readonly requestId: string;
  readonly tool: string;
  readonly observer: ObserveApproval | undefined;
  active: boolean;
}

const approvalRegistry = new WeakMap<object, ApprovalEntry>();
const requestStorage = new AsyncLocalStorage<RequestContext>();

/**
 * 登録アダプターだけに渡す発行関数。発行した実体は、呼出し側が handler へ渡す。
 * この型の関数そのものは承認モジュールの中でだけ作る。
 */
export interface ApprovalIssuer {
  issue<K extends Kind>(kind: K, purpose: string, target?: ApprovalTargetMap[K]): Approved<K> | undefined;
  issueForTool<K extends Kind = Kind>(target?: ApprovalTargetMap[K]): Approved<K> | undefined;
}

export async function runApprovalRequest<T>(
  tool: string,
  observer: ObserveApproval | undefined,
  action: (issuer: ApprovalIssuer) => Promise<T>,
): Promise<T> {
  const context: RequestContext = { requestId: randomUUID(), tool, observer, active: true };
  const issuer: ApprovalIssuer = {
    issue: (kind, purpose, target) => issueApproval(context, kind, purpose, target),
    issueForTool: <K extends Kind = Kind>(target?: ApprovalTargetMap[K]) =>
      issueApproval(context, approvalKindForTool(tool) as K, approvalPurposeForTool(tool), target),
  };
  try {
    return await requestStorage.run(context, () => action(issuer));
  } finally {
    context.active = false;
  }
}

/**
 * 要求に対して承認を発行し、WeakMap への登録直後に観測口へ同期で知らせる。
 * 発行関数はこのモジュールの中に閉じ、登録アダプターへは runApprovalRequest が
 * 要求ごとに作る ApprovalIssuer だけを渡す。文脈が失効していたら発行しない。
 */
function issueApproval<K extends Kind>(
  context: RequestContext,
  kind: K,
  purpose: string,
  targetPayload?: ApprovalTargetMap[K],
): Approved<K> | undefined {
  if (!context.active) return undefined;
  const target = Object.freeze({}) as unknown as Approved<K>;
  approvalRegistry.set(target, {
    requestId: context.requestId,
    kind,
    purpose,
    target: targetPayload,
    context,
  });
  context.observer?.({ requestId: context.requestId, tool: context.tool, kind, purpose, target });
  return target;
}

/**
 * 読み手が I/O を始める前に承認を照合する。偽造・失効・別要求・別種別・別用途は
 * ここで拒む。照合に通った場合だけ、結び付けた対象を返す。
 */
export function requireApproval<K extends Kind>(target: unknown, kind: K, purpose: string): ApprovalEntry {
  if (typeof target !== 'object' || target === null) throw new Error('Approval is not an issued target');
  const entry = approvalRegistry.get(target);
  if (entry === undefined) throw new Error('Approval is not an issued target');
  const context = requestStorage.getStore();
  if (context === undefined || !context.active || !entry.context.active) {
    throw new Error('Approval request is no longer active');
  }
  if (entry.requestId !== context.requestId) throw new Error('Approval belongs to another request');
  if (entry.kind !== kind) throw new Error('Approval kind does not match the reader');
  if (entry.purpose !== purpose) throw new Error('Approval purpose does not match the reader');
  return entry;
}

function isLedgerTarget(target: ApprovalTarget | undefined): target is LedgerApprovalTarget {
  return target !== undefined && 'workspaceId' in target;
}

function isScopePathTarget(target: ApprovalTarget | undefined): target is WorkflowApprovalTarget {
  return target !== undefined && 'cwd' in target && 'allowedProjectRoot' in target;
}

export function ledgerTargetOf(entry: ApprovalEntry): LedgerApprovalTarget {
  if (!isLedgerTarget(entry.target)) throw new Error('Approval has no ledger target');
  return entry.target;
}

export function workflowTargetOf(entry: ApprovalEntry): WorkflowApprovalTarget {
  if (!isScopePathTarget(entry.target)) throw new Error('Approval has no workflow target');
  return entry.target;
}

export function configTargetOf(entry: ApprovalEntry): ConfigApprovalTarget {
  if (!isScopePathTarget(entry.target)) throw new Error('Approval has no config target');
  return entry.target;
}
