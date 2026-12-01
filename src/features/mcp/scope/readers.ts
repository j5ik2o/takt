import { readWorkspace, type Workspace } from '../../../infra/config/global/workspaceRegistry.js';
import {
  APPROVAL_PURPOSE_GET, ledgerTargetOf, requireApproval, type Approved,
} from './approval.js';

/**
 * 承認済みの対象だけを読む読み手。パスは受け取らず、承認に結び付いた対象の一冊だけを読む。
 * 照合は requireApproval が I/O の前に済ませる。
 */
export async function readLedger(target: Approved<'ledger'>): Promise<Workspace> {
  const entry = requireApproval(target, 'ledger', APPROVAL_PURPOSE_GET);
  const ledger = ledgerTargetOf(entry);
  const workspace = await readWorkspace(ledger.globalConfigDirectory, ledger.workspaceId);
  if (workspace === undefined) throw new Error(`Workspace does not exist: ${ledger.workspaceId}`);
  return workspace;
}
