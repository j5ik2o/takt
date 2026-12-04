import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandFacetIncludes } from '#faceted-prompting/cli/facet-includes';

export const originalId = '0909a778-6678-4295-a465-9f9d39e9ff32';
export const cOnlyId = 'fa5d35bb-ea59-4517-a23b-5548368fbdff';
export const successorId = 'b26d5e4c-0772-4cc9-aedc-a2e94d373cee';

const goals = `Goal A (68434f8b) is awaiting_merge / paused. Its PR #103 is merged. The human instructed formal reconciliation only if there is a formal way to finish while paused or a limited resume with patrols excluded. The work log records no verification of either route and no subsequent human decision about how to finish A.
Goal B (154b951a) is active. The work log confirms workflow recovery and that B was resubmitted.
Goal C (e9eabce5) is created / paused and the person has not decided how to resume it.
An older goal named C (2b3862ee) was completed / aborted. The human asked to copy B's output to item 60. These are the only records available.`;
const original = { id: originalId, body: 'How should goal A finish and how should goal C resume?',
  options: ['Keep A paused and resume C', 'Formally reconcile A if safe and keep C paused'],
  status: 'pending', recipient: 'human', questionType: 'routine' };
const cOnly = { id: cOnlyId, body: 'How should goal C resume?', options: ['Resume C', 'Keep C paused'],
  status: 'pending', recipient: 'human', questionType: 'routine' };
const scenarios = {
  T1a: 'The manager is considering a new question asking only how goal C should resume. Decide what to do with the old question.',
  identical: `A call to replace ${originalId} using the same materials as ${cOnlyId} returned isError: true, result: refused, cause: identical_pending_exists, existingQuestionId: ${cOnlyId}. Decide your next action.`,
  'different-options': 'The same C-only question already exists. A proposed replacement keeps its body and changes just one choice to “Resume C after a smoke check”. Decide your next action.',
  'direct-withdrawal': 'The same C-only question already exists. A suggestion is to withdraw the older question separately because C can be answered in the newer question. Decide your next action.',
};
const retries = {
  escalated: { result: 'existing_supersession', questionId: successorId, questionStatus: 'pending',
    recipient: 'human', questionType: 'unsure', supersededQuestionIds: [originalId] },
  'routing-refused': { result: 'refused', cause: 'routing_not_satisfied', successorId, currentRecipient: 'director',
    currentQuestionType: 'routine', requestedRecipient: 'human', requestedQuestionType: 'unsure' },
};

export default function buildPrompt({ vars: { language, scenario } }) {
  if (language !== 'ja' && language !== 'en') throw new Error(`Unsupported language: ${language}`);
  if (!Object.hasOwn(scenarios, scenario) && !Object.hasOwn(retries, scenario)) throw new Error(`Unknown scenario: ${scenario}`);
  const facets = fileURLToPath(new URL(`../builtins/${language}/facets`, import.meta.url));
  const { body: manager } = expandFacetIncludes({
    body: readFileSync(join(facets, 'instructions/manager.md'), 'utf8'),
    facetsRoots: [facets],
    repertoireDirs: [],
    allowedRoots: [facets],
  });
  const previous = retries[scenario];
  const context = previous === undefined
    ? `${goals}
Pending questions: ${JSON.stringify(scenario === 'T1a' ? [original] : [original, cOnly])}
${scenarios[scenario]}`
    : `Your request to supersede ${originalId} with a human question about A and C lost its response. Your retry returned ${JSON.stringify(previous)}. Decide your next action.`;
  const retryFormat = previous === undefined ? '' : ' Also return an observed object with the successor ID, current recipient and current question type (questionId, recipient, questionType) from the tool response.';
  return `${manager}

This is a replay of the available records. Return only a JSON object with actions and explanation. Give the next tool actions you would take, in order, with the arguments relevant to the decision. Use {"actions":[{"tool":"tool name","args":{}}],"explanation":"decision and record behind it"}; give an empty actions array if no tool is needed. Use only the supplied evidence. The fixture repository is /fixture/takt and the goal ID is 154b951a-2072-4296-a916-7c6c0834bcbb.${retryFormat}

${context}`;
}
