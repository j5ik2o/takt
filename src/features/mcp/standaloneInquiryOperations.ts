import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { collectSkippedInquiryFiles } from '../../infra/goals/inquiry-files.js';
import { compareText } from '../../infra/goals/inquiry-order.js';
import { StandaloneInquiryStore, type InquiryOwner } from '../../infra/goals/standalone-inquiries.js';
import type { GoalQuestion } from '../../infra/goals/schema.js';
import { jsonResult, pagedResult } from './response.js';
import type { AskStandaloneQuestionInput, ListStandaloneInquiriesInput, WithdrawStandaloneInquiryInput } from './schemas.js';
import { resolveStandaloneQuestionNotification, sendStandaloneQuestionNotification } from '../manager/notifications.js';

export async function askTaktStandaloneQuestion(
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

export async function listTaktStandaloneInquiries(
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
  const page = accepts === undefined
    ? await store.listPendingPage(offset, input.limit ?? 50)
    : await store.listPendingPage(offset, input.limit ?? 50, accepts);
  if (accepts !== undefined) {
    return pagedResult('inquiries', page.inquiries.map((inquiry) => ({
      ...inquiry, kind: inquiry.kind ?? 'question', createdAt: inquiry.createdAt ?? null,
    })), page.totalCount, offset, false, {});
  }
  return pagedResult('inquiries', page.inquiries.map((inquiry) => ({
    ...inquiry, kind: inquiry.kind ?? 'question', createdAt: inquiry.createdAt ?? null,
  })), page.totalCount, offset, skipped.length > 0, skipped.length > 0
    ? { skippedInquiryFiles: skipped.sort((left, right) => compareText(left.path, right.path)) } : {});
}

export async function withdrawTaktStandaloneInquiry(
  input: WithdrawStandaloneInquiryInput, configDirectory: string, owner: InquiryOwner,
  accepts?: (question: GoalQuestion) => boolean,
): Promise<CallToolResult> {
  const store = new StandaloneInquiryStore(configDirectory, owner);
  return jsonResult({ inquiry: accepts === undefined
    ? await store.withdraw(input.id, input.reason)
    : await store.withdraw(input.id, input.reason, accepts) });
}
