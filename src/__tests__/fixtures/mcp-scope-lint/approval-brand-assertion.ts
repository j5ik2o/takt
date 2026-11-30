// 負例: 承認モジュールの外で、型アサーションから承認を作る。
import type { Approved } from '../../../features/mcp/scope/approval.js';

export function forgedLedgerApproval(): Approved<'ledger'> {
  return {} as unknown as Approved<'ledger'>;
}
