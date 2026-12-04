import { withdrawInquiry } from './inquiry.js';
import { createGoalQuestion } from './questions.js';
import type { Goal, GoalQuestion, GoalQuestionInput, GoalQuestionRoute, GoalQuestionType } from './schema.js';

const reservedReason = /^Superseded by question ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$(?![\s\S])/;

export function supersededReason(successorId: string): string {
  return `Superseded by question ${successorId}`;
}

export function isReservedWithdrawalReason(reason: string): boolean {
  return reservedReason.test(reason);
}

export function supersessionCandidate(goal: Goal, target: GoalQuestion): GoalQuestion | undefined {
  if (target.status !== 'withdrawn' || target.withdrawnAt === undefined || target.withdrawalReason === undefined) return undefined;
  const successorId = reservedReason.exec(target.withdrawalReason)?.[1];
  if (successorId === undefined || successorId === target.id) return undefined;
  return goal.questions?.find((question) => question.id === successorId && question.createdAt === target.withdrawnAt);
}

export function supersededBy(goal: Goal, successor: GoalQuestion): GoalQuestion[] {
  if (successor.createdAt === undefined) return [];
  const reason = supersededReason(successor.id);
  return (goal.questions ?? []).filter((question) => question.id !== successor.id && question.status === 'withdrawn'
    && question.withdrawalReason === reason && question.withdrawnAt === successor.createdAt);
}

type QuestionMaterials = Pick<GoalQuestion, 'kind' | 'body' | 'options' | 'recommendation' | 'targetSha'>;

export function materialsOf(question: QuestionMaterials): QuestionMaterials {
  const { kind = 'question', body, options, recommendation, targetSha } = question;
  return { kind, body, options, recommendation, targetSha };
}

export function sameMaterials(left: QuestionMaterials, right: QuestionMaterials): boolean {
  return left.kind === right.kind && left.body === right.body && left.recommendation === right.recommendation
    && left.targetSha === right.targetSha && left.options?.length === right.options?.length
    && (left.options?.every((option, index) => option === right.options?.[index]) ?? true);
}

export function recipientReached(current: GoalQuestionRoute, requested: GoalQuestionRoute): boolean {
  return requested === 'director' || current === 'human';
}

export function questionTypeReached(current: GoalQuestionType, requested: GoalQuestionType): boolean {
  return current === requested || requested === 'routine';
}

type TargetState = {
  questionId: string;
  status: GoalQuestion['status'];
  recipient: GoalQuestionRoute;
  supersessionCandidate?: string;
};

export type SupersedeRefusal =
  | { cause: 'unknown_target' | 'duplicate_target' | 'self_target'; questionIds: string[] }
  | { cause: 'answered' | 'withdrawn_otherwise' | 'mixed_target_states' | 'superseded_by_other'; targets: TargetState[] }
  | { cause: 'target_set_mismatch'; successorId: string; actualTargetIds: string[]; requestedTargetIds: string[] }
  | { cause: 'materials_mismatch'; successorId: string }
  | { cause: 'routing_not_satisfied'; successorId: string; currentRecipient: GoalQuestionRoute; requestedRecipient: GoalQuestionRoute; currentQuestionType: GoalQuestionType; requestedQuestionType: GoalQuestionType }
  | { cause: 'question_type_mismatch'; successorId: string; currentQuestionType: GoalQuestionType; requestedQuestionType: GoalQuestionType }
  | { cause: 'mixed_targets' | 'recipient_mismatch' | 'human_only_to_routable'; targets: TargetState[] }
  | { cause: 'identical_pending_exists'; existingQuestionId: string; targets: TargetState[] };

type Refused = { kind: 'refused'; refusal: SupersedeRefusal };

export type SupersedeOutcome =
  | { kind: 'created'; goal: Goal; successor: GoalQuestion; supersededQuestionIds: string[] }
  | { kind: 'existing_supersession'; successor: GoalQuestion; supersededQuestionIds: string[] }
  | Refused;

type SupersedeRequest = { successor: GoalQuestion; targetIds: string[] };

export function prepareSupersede(goal: Goal, input: GoalQuestionInput, targetIds: string[], now: string): SupersedeRequest {
  return { successor: createGoalQuestion(goal, input, now), targetIds };
}

function refuse(refusal: SupersedeRefusal): Refused {
  return { kind: 'refused', refusal };
}

function existingOutcome(goal: Goal, current: GoalQuestion, request: SupersedeRequest): Exclude<SupersedeOutcome, { kind: 'created' }> {
  const { successor, targetIds } = request;
  const successorId = current.id;
  const actualTargetIds = supersededBy(goal, current).map(({ id }) => id);
  if (actualTargetIds.length !== targetIds.length || !actualTargetIds.every((id) => targetIds.includes(id))) {
    return refuse({ cause: 'target_set_mismatch', successorId, actualTargetIds, requestedTargetIds: targetIds });
  }
  if (!sameMaterials(materialsOf(current), materialsOf(successor))) return refuse({ cause: 'materials_mismatch', successorId });
  const { recipient: currentRecipient, questionType: currentQuestionType = 'routine' } = current;
  const { recipient: requestedRecipient, questionType: requestedQuestionType = 'routine' } = successor;
  if (!recipientReached(currentRecipient, requestedRecipient)) {
    return refuse({ cause: 'routing_not_satisfied', successorId, currentRecipient, requestedRecipient, currentQuestionType, requestedQuestionType });
  }
  if (!questionTypeReached(currentQuestionType, requestedQuestionType)) {
    return refuse({ cause: 'question_type_mismatch', successorId, currentQuestionType, requestedQuestionType });
  }
  return { kind: 'existing_supersession', successor: current, supersededQuestionIds: actualTargetIds };
}

export function planSupersede(goal: Goal, request: SupersedeRequest, now: string): SupersedeOutcome {
  const { successor, targetIds } = request;
  const ids = new Set(targetIds);
  const questions = goal.questions ?? [];
  if (ids.size !== targetIds.length) {
    return refuse({ cause: 'duplicate_target', questionIds: [...ids].filter((id) => targetIds.indexOf(id) !== targetIds.lastIndexOf(id)) });
  }
  if (ids.has(successor.id)) return refuse({ cause: 'self_target', questionIds: [successor.id] });
  const selected = questions.filter(({ id }) => ids.has(id));
  if (selected.length !== ids.size || selected.length === 0) {
    return refuse({ cause: 'unknown_target', questionIds: targetIds.filter((id) => !selected.some((question) => question.id === id)) });
  }

  const candidates = selected.map((question) => supersessionCandidate(goal, question));
  const targets = selected.map((question, index): TargetState => {
    const candidate = candidates[index];
    return {
      questionId: question.id, status: question.status, recipient: question.recipient,
      ...(candidate === undefined ? {} : { supersessionCandidate: candidate.id }),
    };
  });
  if (selected.some(({ status }) => status === 'answered')) return refuse({ cause: 'answered', targets });
  const [first] = candidates;
  if (first !== undefined && candidates.every((candidate) => candidate?.id === first.id)) {
    return existingOutcome(goal, first, request);
  }
  if (!selected.every(({ status }) => status === 'pending')) {
    const candidateIds = new Set(candidates.flatMap((candidate) => candidate === undefined ? [] : [candidate.id]));
    if (candidateIds.size > 1) return refuse({ cause: 'superseded_by_other', targets });
    if (candidateIds.size === 0 && selected.every(({ status }) => status === 'withdrawn')) {
      return refuse({ cause: 'withdrawn_otherwise', targets });
    }
    return refuse({ cause: 'mixed_target_states', targets });
  }

  if (new Set(selected.map(({ recipient }) => recipient)).size > 1) return refuse({ cause: 'mixed_targets', targets });
  if (selected.some(({ recipient }) => recipient !== successor.recipient)) return refuse({ cause: 'recipient_mismatch', targets });
  if (successor.questionType === 'routine' && selected.some(({ questionType = 'routine' }) => questionType !== 'routine')) {
    return refuse({ cause: 'human_only_to_routable', targets });
  }
  const materials = materialsOf(successor);
  const identical = questions.find((question) => question.status === 'pending' && !ids.has(question.id)
    && question.recipient === successor.recipient && sameMaterials(materialsOf(question), materials));
  if (identical !== undefined) return refuse({ cause: 'identical_pending_exists', existingQuestionId: identical.id, targets });

  if (questions.some(({ id }) => id === successor.id)) throw new Error('Question ID already exists');
  const reason = supersededReason(successor.id);
  const updated = questions.map((question) => ids.has(question.id) ? withdrawInquiry(question, reason, now) : question);
  const created = { ...successor, createdAt: now };
  return { kind: 'created', goal: { ...goal, questions: [...updated, created] }, successor: created, supersededQuestionIds: targetIds };
}
