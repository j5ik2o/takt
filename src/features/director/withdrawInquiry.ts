import { isDirectorHumanInstruction } from '../../core/daemon/directorAuthorization.js';
import type { DirectorInquiryWithdrawal } from '../../core/daemon/directorInquiry.js';
import type { AcceptedEvent } from '../../core/daemon/events.js';
import { FileEventStore } from '../../infra/daemon/eventStore.js';
import type { FileLockContentionOptions } from '../../infra/daemon/lock.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { withManagerLifecycleLock } from '../../infra/conversations/managerLifecycleLock.js';
import { withRepositoryAssignmentLocks } from '../../infra/conversations/assignmentLock.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { GoalStore } from '../../infra/goals/store.js';
import { supersessionCandidate } from '../../infra/goals/supersession.js';
import { withdrawGoalQuestion } from '../../infra/goals/questions.js';
import type { Goal, GoalQuestion } from '../../infra/goals/schema.js';
import { DaemonRouting } from '../daemon/routing.js';

function findGoalQuestion(goal: Goal, questionId: string): GoalQuestion {
  const question = goal.questions?.find(({ id }) => id === questionId);
  if (question === undefined) throw new Error('Question does not exist');
  return question;
}

function latestCandidate(goal: Goal, question: GoalQuestion): string | undefined {
  const visited = new Set([question.id]);
  let current = supersessionCandidate(goal, question);
  while (current !== undefined) {
    if (visited.has(current.id)) return undefined;
    visited.add(current.id);
    const next = supersessionCandidate(goal, current);
    if (next === undefined) return current.id;
    current = next;
  }
  return undefined;
}

export type DirectorInquiryWithdrawalResult = {
  status: 'answered' | 'withdrawn';
  supersessionCandidate?: string;
};

export async function withdrawDirectorManagerInquiry(
  configDirectory: string, { operationId, target }: DirectorInquiryWithdrawal, turn: AcceptedEvent, signal: AbortSignal,
  failIfAssignmentLocked: boolean,
): Promise<DirectorInquiryWithdrawalResult> {
  if (!isDirectorHumanInstruction(turn)) throw new Error('Withdrawing a manager inquiry requires a human message turn');

  const relay = await new FileEventStore(configDirectory).readDirectorDelegationEvent(operationId, signal);
  if (relay?.conversationId !== target.managerId || relay.event.directorConversationId !== turn.conversationId
    || relay.event.origin !== 'human' || relay.event.humanInstructionAt === undefined
    || ('cwd' in target && relay.event.repositoryDirectory !== target.cwd)) {
    throw new Error('An accepted human instruction for the target manager and repository is required');
  }
  const instructionAt = Date.parse(relay.event.humanInstructionAt);
  const validate = (question: GoalQuestion): void => {
    signal.throwIfAborted();
    if (question.recipient !== 'human') throw new Error('The question is outside the human inquiry queue');
    if (question.createdAt !== undefined && instructionAt < Date.parse(question.createdAt)) {
      throw new Error('The human instruction predates this inquiry');
    }
  };

  const reason = `Superseded by human instruction relayed in operation ${operationId}`;
  const routing = new DaemonRouting(configDirectory);
  const lockOptions: FileLockContentionOptions | undefined = failIfAssignmentLocked ? { failIfLocked: true } : undefined;
  return withManagerLifecycleLock(configDirectory, target.managerId, signal, async () => {
    const assignment = (await routing.assignments()).find((item) => conversationId(item) === target.managerId);
    if (assignment === undefined || assignment.kind === 'daemon') throw new Error('Manager is outside the daemon assignment');
    const cwd = 'cwd' in target ? target.cwd : assignment.kind === 'repository' ? assignment.repositoryDirectory : undefined;
    const withdraw = async (): Promise<DirectorInquiryWithdrawalResult> => {
      if (await new DirectorManagerStateStore(configDirectory).isFired(target.managerId)
        || !await routing.permits(assignment, target.managerId)) throw new Error('Manager is outside the daemon assignment');
      if (!('cwd' in target)) {
        // 単独質問の台帳は、この経路からは直接読まない（台帳の I/O は approved reader の関所を通す）。
        // 単独質問の取り下げは別 PR で関所を経由する形にして足す。
        throw new Error('Withdrawing a standalone inquiry is not available in this build');
      }
      const assigned = await routing.display(assignment);
      if (!assigned.repositoryDirectories.includes(target.cwd)
        || !await routing.permits({ kind: 'repository', repositoryDirectory: target.cwd }, target.managerId)) {
        throw new Error('Repository is outside manager assignment');
      }
      const goal = await new GoalStore(target.cwd).update(target.goalId, (current) => {
        validate(findGoalQuestion(current, target.questionId));
        return withdrawGoalQuestion(current, target.questionId, reason);
      });
      const question = findGoalQuestion(goal, target.questionId);
      if (question.status === 'pending') throw new Error('The inquiry is still pending');
      const candidate = latestCandidate(goal, question);
      return { status: question.status, ...(candidate === undefined ? {} : { supersessionCandidate: candidate }) };
    };
    return cwd === undefined ? withdraw() : withRepositoryAssignmentLocks(configDirectory, [cwd], signal, withdraw, lockOptions);
  }, lockOptions);
}
