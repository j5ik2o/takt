import { approvalPurposeForTool } from './approval.js';

/**
 * MCP の全入口の登録表（docs/design/mcp-scope-family.md、PR-1）。
 * 通常サーバーと director の2種類を server で区別し、各道具の用途を purpose に持つ。
 * 用途は列挙・取得・変更の3種類で、登録アダプターはこの表の用途で承認を発行する。
 */

export interface McpToolRegistration {
  readonly server: string;
  readonly name: string;
  readonly purpose: string;
}

export const MCP_SERVER_NAME = 'takt';
export const DIRECTOR_SERVER_NAME = 'takt_director';

const NORMAL_TOOL_NAMES = [
  'takt_abort_epic',
  'takt_abort_goal',
  'takt_add_epic_member',
  'takt_add_workspace_repository',
  'takt_answer_goal_question',
  'takt_approve_goal_proposal',
  'takt_approve_goal_registration',
  'takt_ask_goal_question',
  'takt_ask_standalone_question',
  'takt_check_goal_completion',
  'takt_cleanup_tasks',
  'takt_complete_epic',
  'takt_complete_goal',
  'takt_create_epic',
  'takt_create_goal',
  'takt_create_goal_proposal',
  'takt_enqueue_goal_task',
  'takt_enqueue_task',
  'takt_finish_goal',
  'takt_get_epic',
  'takt_get_epic_verification_recovery',
  'takt_get_goal',
  'takt_get_goal_diff',
  'takt_get_goal_history',
  'takt_get_goal_proposal',
  'takt_get_goal_question',
  'takt_get_goal_registration_proposal',
  'takt_get_goal_relation',
  'takt_get_run',
  'takt_get_workflow',
  'takt_list_epics',
  'takt_list_goal_proposals',
  'takt_list_goal_questions',
  'takt_list_goal_registration_proposals',
  'takt_list_goal_work_log',
  'takt_list_goals',
  'takt_list_runtime_assignments',
  'takt_list_standalone_inquiries',
  'takt_list_tasks',
  'takt_list_workflows',
  'takt_merge_goal_pr',
  'takt_merge_goal_task',
  'takt_notify_goal',
  'takt_pause_goal',
  'takt_publish_pr_failed_goal_task',
  'takt_record_epic_verification_result',
  'takt_record_goal_work_log',
  'takt_recover_goal_task',
  'takt_refresh_epic_targets',
  'takt_register_director_goal',
  'takt_reject_goal_proposal',
  'takt_reject_goal_registration',
  'takt_remove_epic_member',
  'takt_remove_goal_task',
  'takt_remove_workspace_repository',
  'takt_rename_workspace',
  'takt_reopen_goal',
  'takt_replace_epic_member',
  'takt_requeue_goal_task',
  'takt_resolve_goal_notification',
  'takt_resume_goal',
  'takt_retry_goal_task',
  'takt_start_epic_verification',
  'takt_stop_goal_task',
  'takt_tell_run',
  'takt_update_epic_definition',
  'takt_update_goal_branches',
  'takt_verify_goal_specification',
  'takt_wait_command',
  'takt_withdraw_goal_question',
  'takt_withdraw_standalone_inquiry',
] as const;

const DIRECTOR_TOOL_NAMES = [
  'takt_add_manager',
  'takt_answer_goal_question',
  'takt_escalate_goal_question',
  'takt_fire_manager',
  'takt_get_director_history',
  'takt_get_github_item',
  'takt_get_goal',
  'takt_get_goal_question',
  'takt_list_director_history',
  'takt_list_goal_questions',
  'takt_list_goals',
  'takt_list_manager_inquiries',
  'takt_list_managers',
  'takt_notify_human',
  'takt_set_goal_question_route',
  'takt_tell_manager',
  'takt_withdraw_manager_inquiry',
] as const;

export const MCP_TOOL_REGISTRATIONS: readonly McpToolRegistration[] = [
  ...NORMAL_TOOL_NAMES.map((name) => ({ server: MCP_SERVER_NAME, name, purpose: approvalPurposeForTool(name) })),
  ...DIRECTOR_TOOL_NAMES.map((name) => ({ server: DIRECTOR_SERVER_NAME, name, purpose: approvalPurposeForTool(name) })),
];
