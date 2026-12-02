import { StandaloneInquiryStore } from '../../../infra/goals/standalone-inquiries.js';
import { collectSkippedInquiryFiles, type SkippedInquiryFile } from '../../../infra/goals/inquiry-files.js';
import type { GoalQuestion, GoalQuestionInput } from '../../../infra/goals/schema.js';
import {
  APPROVAL_PURPOSE_LIST, APPROVAL_PURPOSE_MUTATE, questionStoreTargetOf, questionTargetOf,
  requireApproval, type Approved,
} from './approval.js';

/**
 * 単独質問の承認済み I/O 層。パスや所有者は受け取らず、関所が束縛した対象だけを扱う。
 * すべての入口が、I/O を始める前に requireApproval で偽造・失効・別要求・種別・用途を照合する。
 */

export interface StandaloneInquiryPage {
  readonly offset: number;
  readonly limit: number;
}

export interface StandaloneInquiryPageResult {
  readonly inquiries: readonly GoalQuestion[];
  readonly totalCount: number;
  /** 全件権限の一覧だけで返す。限定読者には範囲外ファイルの存在を知らせない。 */
  readonly skippedInquiryFiles?: readonly SkippedInquiryFile[];
}

export async function listStandaloneInquiries(
  target: Approved<'questionStore'>, page: StandaloneInquiryPage,
): Promise<StandaloneInquiryPageResult> {
  const entry = requireApproval(target, 'questionStore', APPROVAL_PURPOSE_LIST);
  const { globalConfigDirectory, owner, visibility } = questionStoreTargetOf(entry);
  if (visibility.kind === 'full') {
    const { reports, skipped } = collectSkippedInquiryFiles();
    const result = await new StandaloneInquiryStore(globalConfigDirectory, owner, reports).listPendingPage(page.offset, page.limit);
    return { ...result, ...(skipped.length > 0 ? { skippedInquiryFiles: skipped } : {}) };
  }
  return await new StandaloneInquiryStore(globalConfigDirectory, owner)
    .listPendingPageForOrigins(page.offset, page.limit, visibility.originRepositories);
}

export async function createStandaloneInquiry(
  target: Approved<'question'>, input: GoalQuestionInput,
): Promise<GoalQuestion> {
  const entry = requireApproval(target, 'question', APPROVAL_PURPOSE_MUTATE);
  const mutation = questionTargetOf(entry);
  if (mutation.action !== 'ask') throw new Error('Approval is not for asking a standalone inquiry');
  if (!mutation.notificationConfigVerified) throw new Error('Notification configuration was not verified');
  return await new StandaloneInquiryStore(mutation.globalConfigDirectory, mutation.owner)
    .create(input, mutation.originRepository);
}

export async function withdrawStandaloneInquiry(
  target: Approved<'question'>, reason?: string,
): Promise<GoalQuestion> {
  const entry = requireApproval(target, 'question', APPROVAL_PURPOSE_MUTATE);
  const mutation = questionTargetOf(entry);
  if (mutation.action !== 'withdraw') throw new Error('Approval is not for withdrawing a standalone inquiry');
  const store = new StandaloneInquiryStore(mutation.globalConfigDirectory, mutation.owner);
  return mutation.visibility.kind === 'full'
    ? await store.withdraw(mutation.questionId, reason)
    : await store.withdrawFromOrigins(mutation.questionId, reason, mutation.visibility.originRepositories);
}
