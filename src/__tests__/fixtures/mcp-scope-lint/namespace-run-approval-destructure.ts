// 負例: 承認モジュールの名前空間から、承認の要求を始める関数を別名で取り出す。
import * as approval from '../../../features/mcp/scope/approval.js';

const { runApprovalRequest: start } = approval;
export const startFromOutside = start;
