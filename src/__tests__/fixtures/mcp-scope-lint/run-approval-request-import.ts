// 負例: 承認の要求を始める関数を、承認モジュールと登録アダプターの外から import する。
import { runApprovalRequest } from '../../../features/mcp/scope/approval.js';

export const startFromOutside = runApprovalRequest;
