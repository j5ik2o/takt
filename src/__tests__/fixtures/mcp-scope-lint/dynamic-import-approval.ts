// 負例: 承認モジュールを動的に import して、承認の要求を始める関数に届く。
export async function startFromOutside(): Promise<unknown> {
  const approval = await import('../../../features/mcp/scope/approval.js');
  return approval.runApprovalRequest;
}
