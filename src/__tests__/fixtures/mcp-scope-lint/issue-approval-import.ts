// 負例: 承認の発行関数を、承認モジュールと登録アダプターの外から import する。
import { issueApproval } from '../../../features/mcp/scope/approval.js';

export const issueFromOutside = issueApproval;
