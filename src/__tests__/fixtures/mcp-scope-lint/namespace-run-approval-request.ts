// 負例: 承認モジュールを名前空間で import し、承認の要求を始める関数に届く。
import * as approval from '../../../features/mcp/scope/approval.js';

export const startFromOutside = approval.runApprovalRequest;
