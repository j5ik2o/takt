import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { expect, it } from 'vitest';
import { askStandaloneQuestionInputSchema, withdrawGoalQuestionInputSchema } from '../features/mcp/schemas.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { answerGoalQuestion, escalateGoalQuestion, setGoalQuestionRoute, withdrawGoalQuestion, withdrawPendingGoalQuestions } from '../infra/goals/questions.js';
import { planSupersede, prepareSupersede, supersededBy, supersededReason, supersessionCandidate } from '../infra/goals/supersession.js';
import type { Goal, GoalQuestion, GoalQuestionInput } from '../infra/goals/schema.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';

const now = '2026-11-24T10:00:00.000Z';
const old = createInquiry({ body: 'A and C' }, now);
const later = { body: 'Updated A and C', options: ['Keep A paused and resume C'] };
const withQuestions = (...questions: GoalQuestion[]): Goal => ({ ...goalRecord(), questions });
const replace = (goal: Goal, ids: string[], input: GoalQuestionInput = later) =>
  planSupersede(goal, prepareSupersede(goal, input, ids, now), now);

function createReplacement(goal: Goal, ids: string[], input: GoalQuestionInput = later) {
  const result = replace(goal, ids, input);
  if (result.kind !== 'created') throw new Error(`Expected creation, got ${result.kind}`);
  return result;
}

it('returns an answered successor with its current status and the complete target set', () => {
  const second = createInquiry({ body: 'C only' });
  const created = createReplacement(withQuestions(old, second), [old.id, second.id]);
  const answered = answerGoalQuestion(created.goal, created.successor.id, 'Leave A paused', 'mcp', 'human');
  expect(replace(answered, [second.id, old.id])).toMatchObject({
    kind: 'existing_supersession', successor: { id: created.successor.id, status: 'answered' },
    supersededQuestionIds: [old.id, second.id],
  });
});

it('checks recipient and question type separately when returning a successor', () => {
  const directorGoal = { ...withQuestions({ ...old, recipient: 'director' }), questionRoute: 'director' } satisfies Goal;
  const created = createReplacement(directorGoal, [old.id]);
  expect(replace(created.goal, [old.id], { ...later, questionType: 'unsure' })).toMatchObject({
    refusal: { cause: 'routing_not_satisfied', currentRecipient: 'director', requestedRecipient: 'human' },
  });

  const fact = createReplacement(withQuestions(old), [old.id], { ...later, questionType: 'humanFact' });
  expect(replace(fact.goal, [old.id], { ...later, questionType: 'permission' })).toMatchObject({
    refusal: { cause: 'question_type_mismatch', currentQuestionType: 'humanFact', requestedQuestionType: 'permission' },
  });
});

it('refuses mixed routing and preserves human-only decisions on future route changes', () => {
  const director = createInquiry({ body: 'Whether to review', recipient: 'director' });
  expect(replace(withQuestions(old, director), [old.id, director.id])).toMatchObject({ refusal: { cause: 'mixed_targets' } });
  expect(replace(withQuestions(director), [director.id])).toMatchObject({ refusal: { cause: 'recipient_mismatch' } });
  expect(replace(withQuestions({ ...old, questionType: 'irreversible' }), [old.id])).toMatchObject({
    refusal: { cause: 'human_only_to_routable' },
  });
  const unrelated = createInquiry({ ...later, recipient: 'director' });
  expect(replace(withQuestions(old, unrelated), [old.id])).toMatchObject({ kind: 'created' });
});

it('refuses targets already replaced by different successors and distinguishes otherwise withdrawn targets', () => {
  const other = createInquiry({ body: 'Different issue' });
  const first = createReplacement(withQuestions(old, other), [old.id]);
  const second = createReplacement(first.goal, [other.id], { body: 'Different replacement' });
  expect(replace(second.goal, [old.id, other.id])).toMatchObject({ refusal: { cause: 'superseded_by_other' } });
  const withdrawn = withdrawGoalQuestion(withQuestions(old, other), old.id, 'Superseded by human instruction relayed in operation 1');
  expect(replace(withdrawn, [old.id])).toMatchObject({ refusal: { cause: 'withdrawn_otherwise' } });
  expect(replace(withdrawn, [old.id, other.id])).toMatchObject({ refusal: { cause: 'mixed_target_states' } });
});

it('requires an exact reserved reason, two equal timestamps and a different in-goal ID', () => {
  const created = createReplacement(withQuestions(old), [old.id]);
  const s = created.successor;
  const target = { ...old, status: 'withdrawn' as const, withdrawalReason: supersededReason(s.id), withdrawnAt: now };
  expect(supersessionCandidate(withQuestions(target, s), target)).toBe(s);
  for (const invalid of [
    { ...target, withdrawnAt: undefined },
    { ...target, withdrawnAt: '2026-11-24T11:00:00.000Z' },
    { ...target, withdrawalReason: supersededReason(old.id) },
    { ...target, withdrawalReason: `${supersededReason(s.id)}
` },
  ]) {
    expect(supersessionCandidate(withQuestions(invalid, s), invalid)).toBeUndefined();
  }
  const missingTimestamps = { ...target, withdrawnAt: undefined };
  expect(supersessionCandidate(withQuestions(missingTimestamps, { ...s, createdAt: undefined }), missingTimestamps)).toBeUndefined();
  expect(supersessionCandidate(withQuestions(target), target)).toBeUndefined();
});

it('rejects invalid targets and keeps the reserved reason out of ordinary withdrawal and supersedes out of standalone asks', () => {
  const goal = withQuestions(old);
  expect(replace(goal, [old.id, old.id])).toMatchObject({ refusal: { cause: 'duplicate_target', questionIds: [old.id] } });
  const missing = randomUUID();
  expect(replace(goal, [old.id, missing])).toMatchObject({ refusal: { cause: 'unknown_target', questionIds: [missing] } });
  expect(planSupersede(goal, { successor: old, targetIds: [old.id] }, now)).toMatchObject({ refusal: { cause: 'self_target' } });

  const cwd = process.cwd();
  const input = { cwd, goalId, questionId: old.id };
  expect(withdrawGoalQuestionInputSchema.safeParse(input).success).toBe(true);
  expect(withdrawGoalQuestionInputSchema.safeParse({ ...input, reason: supersededReason(old.id) }).success).toBe(false);
  expect(withdrawGoalQuestionInputSchema.safeParse({ ...input, reason: 'Superseded by human instruction relayed in operation 1' }).success).toBe(true);
  expect(askStandaloneQuestionInputSchema.safeParse({ cwd, body: later.body }).success).toBe(true);
  expect(askStandaloneQuestionInputSchema.safeParse({ cwd, body: later.body, supersedes: [old.id] }).success).toBe(false);
});

it('preserves question history and supersession invariants across generated operation sequences', () => {
  const operations = fc.constantFrom('ask', 'replace', 'retry', 'route', 'promote', 'answer', 'withdraw', 'director-withdraw', 'abort');
  const step = fc.record({ operation: operations, offset: fc.nat(30), human: fc.boolean(), pair: fc.boolean() });
  fc.assert(fc.property(fc.array(step, { maxLength: 60 }), (steps) => {
    let goal = withQuestions(old);
    let retry: { ids: string[]; input: GoalQuestionInput } | undefined;
    for (const [index, { operation, offset, human, pair }] of steps.entries()) {
      const before = goal;
      const previousQuestions = goal.questions ?? [];
      const selected = previousQuestions.at(offset % Math.max(previousQuestions.length, 1));
      const second = previousQuestions.at((offset + 1) % Math.max(previousQuestions.length, 1));
      const pending = selected?.status === 'pending' ? selected : undefined;
      const recipient = human ? 'human' : 'director';
      if (goal.executionStatus !== 'aborted') {
        switch (operation) {
          case 'ask':
            goal = { ...goal, questions: [...previousQuestions, createInquiry({ body: `Decision ${index}`, recipient: goal.questionRoute })] };
            break;
          case 'replace':
          case 'retry': {
            const ids = selected === undefined ? [] : [selected.id, ...(!pair || second === undefined ? [] : [second.id])];
            const request = operation === 'retry' ? retry : { ids, input: { body: `Replacement ${index}`, questionType: human ? 'permission' : 'routine' } } satisfies NonNullable<typeof retry>;
            if (request === undefined || request.ids.length === 0) break;
            const result = replace(goal, request.ids, request.input);
            if (result.kind === 'created') {
              retry = request;
              goal = result.goal;
              expect(result.successor.status).toBe('pending');
              expect(goal.questions).toHaveLength(previousQuestions.length + 1);
              expect(new Set(supersededBy(goal, result.successor).map(({ id }) => id))).toEqual(new Set(request.ids));
              for (const target of previousQuestions.filter(({ id }) => request.ids.includes(id))) {
                expect(target.status).toBe('pending');
                expect(target.recipient).toBe(result.successor.recipient);
                if (target.questionType !== 'routine') expect(result.successor.questionType).not.toBe('routine');
              }
            } else if (result.kind === 'existing_supersession') {
              expect(new Set(result.supersededQuestionIds)).toEqual(new Set(request.ids));
              expect(previousQuestions).toContain(result.successor);
            }
            break;
          }
          case 'route':
            goal = setGoalQuestionRoute(goal, recipient);
            break;
          case 'promote':
            if (pending?.recipient === 'director') goal = escalateGoalQuestion(goal, pending.id);
            break;
          case 'answer':
            if (pending !== undefined) goal = answerGoalQuestion(goal, pending.id, 'Answer', 'mcp', pending.recipient);
            break;
          case 'withdraw':
          case 'director-withdraw':
            if (selected !== undefined && (operation === 'withdraw' || selected.recipient === 'human')) {
              goal = withdrawGoalQuestion(goal, selected.id, 'Decision resolved by a human instruction');
            }
            break;
          case 'abort':
            goal = withdrawPendingGoalQuestions({ ...goal, executionStatus: 'aborted' }, 'Goal was aborted', now);
            break;
        }
      }
      const current = goal.questions ?? [];
      expect(new Set(current.map(({ id }) => id)).size).toBe(current.length);
      for (const question of before.questions ?? []) {
        const saved = current.find(({ id }) => id === question.id);
        expect(saved).toBeDefined();
        if (question.status !== 'pending') expect(saved).toEqual(question);
      }
      if (goal.executionStatus === 'aborted') expect(current.every(({ status }) => status !== 'pending')).toBe(true);
      for (const question of current) {
        const candidate = supersessionCandidate(goal, question);
        if (candidate === undefined) continue;
        expect(candidate.id).not.toBe(question.id);
        expect(question.withdrawnAt).toBe(candidate.createdAt);
        expect(current).toContain(candidate);
      }
    }
  }));
});
