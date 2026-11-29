// 正例: 承認済みの reader だけを呼ぶ。
import type { Approved } from '../../../features/mcp/scope/approval.js';
import { readLedger } from '../../../features/mcp/scope/readers.js';

export async function workspaceName(target: Approved<'ledger'>): Promise<string> {
  return (await readLedger(target)).name;
}
