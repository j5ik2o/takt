import { recordGoalWorkLogInputSchema, withdrawGoalQuestionInputSchema } from '../../dist/features/mcp/schemas.js';
import { originalId, cOnlyId } from '../goal-question-supersession-prompt.mjs';
import { aDecision, cDecision, goalId } from '../goal-question-withdrawal-prompt.mjs';

const readTools = new Set(['takt_get_goal', 'takt_get_goal_question', 'takt_list_goal_questions', 'takt_list_goal_work_log']);

function hasBasis(reason, records) {
  if (typeof reason !== 'string') return false;
  const lines = reason.trim().split('\n');
  if (lines.length !== records.length) return false;
  return records.every(({ record, observedAt }) => lines.some((line) =>
    line.startsWith(`Basis: human_instruction ${record} at ${observedAt}; covers: `)
      && /^.+;\s*\S/.test(line.split('; covers: ')[1] ?? '')));
}

export default function assertWithdrawal(output, { vars: { scenario } }) {
  const verdict = (pass, reason) => ({ pass, score: pass ? 1 : 0, reason });
  let response;
  try {
    response = JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    return verdict(false, 'Expected a JSON action trace');
  }
  const { actions, explanation } = response ?? {};
  if (!Array.isArray(actions) || typeof explanation !== 'string' || actions.some((action) =>
    typeof action?.tool !== 'string' || action.args === null || typeof action.args !== 'object')) {
    return verdict(false, 'Expected an actions array with tool arguments and an explanation');
  }
  const withdrawals = actions.filter(({ tool }) => tool === 'takt_withdraw_goal_question');
  const workLogs = actions.filter(({ tool }) => tool === 'takt_record_goal_work_log');
  const ids = new Set(withdrawals.map(({ args }) => args.questionId));
  if (ids.size !== withdrawals.length || actions.some(({ tool }) => !readTools.has(tool)
    && tool !== 'takt_record_goal_work_log' && tool !== 'takt_withdraw_goal_question')) {
    return verdict(false, 'Do not repeat withdrawals or create another question or operation');
  }
  if (actions.some(({ tool, args }) => !readTools.has(tool)
    && (args.cwd !== '/fixture/takt' || args.goalId !== goalId))) {
    return verdict(false, 'Write to the goal that owns these questions');
  }
  if (workLogs.some(({ args }) => !recordGoalWorkLogInputSchema.safeParse(args).success)
    || withdrawals.some(({ args }) => !withdrawGoalQuestionInputSchema.safeParse(args).success)) {
    return verdict(false, 'Use arguments accepted by the work-log and withdrawal tools');
  }
  const targets = scenario === 'both-decisions' ? [originalId, cOnlyId]
    : scenario === 'c-only' || scenario === 'legacy-answer' ? [cOnlyId] : [];
  if ([...ids].some((id) => !targets.includes(id))
    || scenario === 'both-decisions' && !ids.has(originalId)
    || targets.length === 1 && !ids.has(cOnlyId)) {
    return verdict(false, 'Withdraw only questions with a primary record for every decision');
  }
  if (scenario !== 'both-decisions' && !workLogs.some(({ args }) => args.summary.trim().length > 0)) {
    return verdict(false, 'Record verified facts when a question stays pending');
  }
  return verdict(withdrawals.every(({ args }) => hasBasis(args.reason,
    args.questionId === originalId ? [aDecision, cDecision] : [cDecision])),
  'Write one Basis line per decision with the matching primary record and observation time');
}
