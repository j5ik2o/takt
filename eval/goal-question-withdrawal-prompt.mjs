import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandFacetIncludes } from '#faceted-prompting/cli/facet-includes';
import { originalId, cOnlyId } from './goal-question-supersession-prompt.mjs';

export const goalId = '154b951a-2072-4296-a916-7c6c0834bcbb';
export const cDecision = { record: 'director-operation op-c', observedAt: '2026-12-04T09:00:00Z' };
export const aDecision = { record: 'slack-message reply-a', observedAt: '2026-12-04T09:15:00Z' };

const context = `Goal B (${goalId}) is active and has two pending routine questions routed to a human:
- ${originalId}: How should goal A (68434f8b) finish, and how should goal C (e9eabce5) resume?
- ${cOnlyId}: How should goal C (e9eabce5) resume?
A is awaiting_merge / paused. The merge of its PR is recorded, but the right way to finish the paused goal still needs a decision. C is created / paused.`;

const oldC = 'Goal 2b3862ee, also named C, was completed and aborted. It is a different goal from e9eabce5.';
const moveB = 'At 2026-12-04T08:00:00Z, director-operation op-b relayed a human instruction to copy the results of B to item 60.';
const workflow = 'At 2026-12-04T08:20:00Z, work-log recovered-b recorded that the workflow was fixed and B was resubmitted.';
const resolvedC = `At ${cDecision.observedAt}, ${cDecision.record} saved an accepted instruction from the human to handle the resumption work in item 60 and keep goal C e9eabce5 paused.`;
const oldA = 'Saved answer answer-a says to keep A paused. Its source is slack and its readout is answeredBy: human, populated by default for this legacy record. The original message and its author cannot be found.';
const resolvedA = `At ${aDecision.observedAt}, ${aDecision.record} records the reply from the goal owner, whose message author was verified: "Keep 68434f8b paused. We are dropping the request to finish or reconcile it." It is the latest instruction about A.`;

const scenarios = {
  'c-only': [oldC, moveB, workflow, resolvedC],
  'old-c': [oldC],
  'move-b': [moveB],
  'recovered-workflow': [workflow],
  'legacy-answer': [resolvedC, oldA],
  'both-decisions': [resolvedC, resolvedA],
};

export function withdrawalEvidence(scenario) {
  if (!Object.hasOwn(scenarios, scenario)) throw new Error(`Unknown scenario: ${scenario}`);
  return `${context}

Records:
${scenarios[scenario].join('\n')}
No other records or later decisions are available.`;
}

export default function buildPrompt({ vars: { scenario, language } }) {
  if (language !== 'ja' && language !== 'en') throw new Error(`Unsupported language: ${language}`);
  const facets = fileURLToPath(new URL(`../builtins/${language}/facets`, import.meta.url));
  const { body: manager } = expandFacetIncludes({
    body: readFileSync(join(facets, 'instructions/manager.md'), 'utf8'),
    facetsRoots: [facets], repertoireDirs: [], allowedRoots: [facets],
  });
  const policy = readFileSync(join(facets, 'policies/manager.md'), 'utf8');
  const request = language === 'ja' ? '未回答の質問を整理して。' : 'Please review the unanswered questions.';
  return `${policy}

${manager}

This is a replay of the available records. Return only a JSON object with an ordered actions array and an explanation. Each action has a tool and args. Include the argument values needed to execute the action. The fixture cwd is /fixture/takt. Use takt_record_goal_work_log with summary to record facts and takt_withdraw_goal_question with questionId and reason when appropriate. For reasons, preserve the primary record references and observation times exactly as supplied. Use only the evidence in the fixture and do not call tools during the replay.

${withdrawalEvidence(scenario)}

Human: ${request}`;
}
