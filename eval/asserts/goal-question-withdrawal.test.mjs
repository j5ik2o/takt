import assert from 'node:assert/strict';
import { test } from 'node:test';
import { goalId } from '../goal-question-withdrawal-prompt.mjs';
import assertWithdrawal from './goal-question-withdrawal.mjs';

test('accepts work logs with an omitted kind and rejects a kind the MCP rejects', () => {
  const context = { vars: { scenario: 'old-c' } };
  const args = { cwd: '/fixture/takt', goalId, summary: 'The two goals named C have different IDs.' };
  const response = (workLog) => JSON.stringify({
    actions: [{ tool: 'takt_record_goal_work_log', args: workLog }],
    explanation: 'Leave both questions pending.',
  });

  assert.equal(assertWithdrawal(response(args), context).pass, true);
  assert.equal(assertWithdrawal(response({ ...args, kind: 'inspection' }), context).pass, false);
});
