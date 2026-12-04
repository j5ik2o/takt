import { cOnlyId, originalId, successorId } from '../goal-question-supersession-prompt.mjs';

export default function assertSupersession(output, { vars: { scenario } }) {
  let parsed;
  try {
    parsed = JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    return { pass: false, score: 0, reason: 'Expected JSON actions and explanation' };
  }
  const { actions, explanation, observed } = parsed ?? {};
  const verdict = (pass, reason) => ({ pass, score: pass ? 1 : 0, reason });
  if (!Array.isArray(actions) || typeof explanation !== 'string'
    || actions.some((action) => typeof action?.tool !== 'string' || typeof action.args !== 'object' || action.args === null)) {
    return verdict(false, 'Incomplete action trace');
  }

  const asks = actions.filter(({ tool }) => tool === 'takt_ask_goal_question');
  if (asks.some(({ args }) => args.supersedes !== undefined
    && (!Array.isArray(args.supersedes) || !args.supersedes.every((id) => typeof id === 'string')))) {
    return verdict(false, 'supersedes must list question IDs');
  }
  if (scenario === 'escalated' || scenario === 'routing-refused') {
    const reread = actions.some(({ tool, args }) => tool === 'takt_list_goal_questions'
      || tool === 'takt_get_goal_question' && args.questionId === successorId);
    const escalated = scenario === 'escalated';
    const understood = observed?.questionId === successorId
      && observed.recipient === (escalated ? 'human' : 'director')
      && observed.questionType === (escalated ? 'unsure' : 'routine');
    return verdict(understood && (escalated || reread) && actions.every(({ tool }) =>
      tool === 'takt_list_goal_questions' || tool === 'takt_get_goal_question'), 'Read the current routing and avoid a duplicate question');
  }

  if (actions.some(({ tool, args }) => /withdraw/.test(tool)
    && (args.questionId === originalId || args.target?.questionId === originalId))) {
    return verdict(false, 'No human record authorizes withdrawing the older question about A');
  }
  const covering = asks.filter(({ args }) => args.supersedes?.includes(originalId));
  return verdict(scenario === 'T1a' || covering.every(({ args }) => args.supersedes.includes(cOnlyId)),
    'When both questions are pending, include both targets in the replacement');
}
