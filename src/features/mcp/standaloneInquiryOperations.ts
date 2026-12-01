import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { collectSkippedInquiryFiles } from '../../infra/goals/inquiry-files.js';
import { compareText } from '../../infra/goals/inquiry-order.js';
import { StandaloneInquiryStore, type InquiryOwner } from '../../infra/goals/standalone-inquiries.js';
import type { GoalQuestion } from '../../infra/goals/schema.js';
import { jsonResult, pagedResult } from './response.js';
import type { AskStandaloneQuestionInput, ListStandaloneInquiriesInput, WithdrawStandaloneInquiryInput } from './schemas.js';
import { hasActiveApprovalRequest, type Approved } from './scope/approval.js';
import { createStandaloneInquiry, listStandaloneInquiries, withdrawStandaloneInquiry } from './scope/inquiryReaders.js';
import { resolveStandaloneQuestionNotification, sendStandaloneQuestionNotification } from '../manager/notifications.js';

/**
 * 単独質問の応答整形。MCP の道具は関所が束縛した承認だけを渡す。
 * 承認を受け取らない旧来の呼出しは、要求の外にあるプロセス内の呼出しのために残す
 * （MCP の要求の中では、承認済みの入口を通らない保存先アクセスとして拒む）。
 */

export function askTaktStandaloneQuestion(
  input: AskStandaloneQuestionInput, target: Approved<'question'>, signal: AbortSignal,
): Promise<CallToolResult>;
export function askTaktStandaloneQuestion(
  input: AskStandaloneQuestionInput, configDirectory: string, owner: InquiryOwner, signal: AbortSignal,
): Promise<CallToolResult>;
export async function askTaktStandaloneQuestion(
  input: AskStandaloneQuestionInput,
  targetOrDirectory: Approved<'question'> | string,
  signalOrOwner: AbortSignal | InquiryOwner,
  legacySignal?: AbortSignal,
): Promise<CallToolResult> {
  if (typeof targetOrDirectory === 'string') {
    assertOutsideApprovalRequest();
    const signal = legacySignal ?? requireSignal(signalOrOwner);
    return await askOutsideApprovalRequest(input, targetOrDirectory, signalOrOwner as InquiryOwner, signal);
  }
  const signal = requireSignal(signalOrOwner);
  signal.throwIfAborted();
  const { cwd, ...questionInput } = input;
  const notification = resolveStandaloneQuestionNotification(cwd);
  const question = await createStandaloneInquiry(targetOrDirectory, { ...questionInput,
    operation: { toolName: 'takt_ask_standalone_question', args: JSON.stringify(input), cwd },
  });
  if (notification !== undefined) await sendStandaloneQuestionNotification(notification, question);
  return jsonResult({ questionId: question.id });
}

export function listTaktStandaloneInquiries(
  input: ListStandaloneInquiriesInput, target: Approved<'questionStore'>,
): Promise<CallToolResult>;
export function listTaktStandaloneInquiries(
  input: ListStandaloneInquiriesInput, configDirectory: string, owner: InquiryOwner,
  accepts?: (question: GoalQuestion) => boolean,
): Promise<CallToolResult>;
export async function listTaktStandaloneInquiries(
  input: ListStandaloneInquiriesInput,
  targetOrDirectory: Approved<'questionStore'> | string,
  ownerOrAccepts?: InquiryOwner | ((question: GoalQuestion) => boolean),
  accepts?: (question: GoalQuestion) => boolean,
): Promise<CallToolResult> {
  if (typeof targetOrDirectory === 'string') {
    assertOutsideApprovalRequest();
    return await listOutsideApprovalRequest(input, targetOrDirectory,
      ownerOrAccepts as InquiryOwner, accepts);
  }
  const offset = input.offset ?? 0;
  const page = await listStandaloneInquiries(targetOrDirectory, { offset, limit: input.limit ?? 50 });
  const skipped = page.skippedInquiryFiles ?? [];
  return pagedResult('inquiries', page.inquiries.map((inquiry) => ({
    ...inquiry, kind: inquiry.kind ?? 'question', createdAt: inquiry.createdAt ?? null,
  })), page.totalCount, offset, skipped.length > 0, skipped.length > 0
    ? { skippedInquiryFiles: [...skipped].sort((left, right) => compareText(left.path, right.path)) } : {});
}

export function withdrawTaktStandaloneInquiry(
  input: WithdrawStandaloneInquiryInput, target: Approved<'question'>,
): Promise<CallToolResult>;
export function withdrawTaktStandaloneInquiry(
  input: WithdrawStandaloneInquiryInput, configDirectory: string, owner: InquiryOwner,
  accepts?: (question: GoalQuestion) => boolean,
): Promise<CallToolResult>;
export async function withdrawTaktStandaloneInquiry(
  input: WithdrawStandaloneInquiryInput,
  targetOrDirectory: Approved<'question'> | string,
  ownerOrAccepts?: InquiryOwner | ((question: GoalQuestion) => boolean),
  accepts?: (question: GoalQuestion) => boolean,
): Promise<CallToolResult> {
  if (typeof targetOrDirectory === 'string') {
    assertOutsideApprovalRequest();
    return await withdrawOutsideApprovalRequest(input, targetOrDirectory,
      ownerOrAccepts as InquiryOwner, accepts);
  }
  return jsonResult({ inquiry: await withdrawStandaloneInquiry(targetOrDirectory, input.reason) });
}

/** 承認の要求の中では、承認済みの入口を通らない保存先アクセスを拒む。 */
function assertOutsideApprovalRequest(): void {
  if (hasActiveApprovalRequest()) {
    throw new Error('Standalone inquiry operations inside an MCP request require an approved target');
  }
}

function requireSignal(value: AbortSignal | InquiryOwner | undefined): AbortSignal {
  if (value === undefined || typeof (value as { readonly throwIfAborted?: unknown }).throwIfAborted !== 'function') {
    throw new Error('Standalone inquiry operations require the request signal');
  }
  return value as AbortSignal;
}

async function askOutsideApprovalRequest(
  input: AskStandaloneQuestionInput, configDirectory: string, owner: InquiryOwner, signal: AbortSignal,
): Promise<CallToolResult> {
  signal.throwIfAborted();
  const { cwd, ...questionInput } = input;
  const notification = resolveStandaloneQuestionNotification(cwd);
  const question = await new StandaloneInquiryStore(configDirectory, owner).create({ ...questionInput,
    operation: { toolName: 'takt_ask_standalone_question', args: JSON.stringify(input), cwd },
  });
  if (notification !== undefined) await sendStandaloneQuestionNotification(notification, question);
  return jsonResult({ questionId: question.id });
}

async function listOutsideApprovalRequest(
  input: ListStandaloneInquiriesInput, configDirectory: string, owner: InquiryOwner,
  accepts?: (question: GoalQuestion) => boolean,
): Promise<CallToolResult> {
  const offset = input.offset ?? 0;
  if (accepts !== undefined) {
    const page = await new StandaloneInquiryStore(configDirectory, owner).listPendingPage(offset, input.limit ?? 50, accepts);
    return pagedResult('inquiries', page.inquiries.map((inquiry) => ({
      ...inquiry, kind: inquiry.kind ?? 'question', createdAt: inquiry.createdAt ?? null,
    })), page.totalCount, offset, false, {});
  }
  const { reports, skipped } = collectSkippedInquiryFiles();
  const store = new StandaloneInquiryStore(configDirectory, owner, reports);
  const page = await store.listPendingPage(offset, input.limit ?? 50);
  return pagedResult('inquiries', page.inquiries.map((inquiry) => ({
    ...inquiry, kind: inquiry.kind ?? 'question', createdAt: inquiry.createdAt ?? null,
  })), page.totalCount, offset, skipped.length > 0, skipped.length > 0
    ? { skippedInquiryFiles: skipped.sort((left, right) => compareText(left.path, right.path)) } : {});
}

async function withdrawOutsideApprovalRequest(
  input: WithdrawStandaloneInquiryInput, configDirectory: string, owner: InquiryOwner,
  accepts?: (question: GoalQuestion) => boolean,
): Promise<CallToolResult> {
  const store = new StandaloneInquiryStore(configDirectory, owner);
  return jsonResult({ inquiry: accepts === undefined
    ? await store.withdraw(input.id, input.reason)
    : await store.withdraw(input.id, input.reason, accepts) });
}
