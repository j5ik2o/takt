import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTaktMcpServer } from '../features/mcp/server.js';
import { ensureManagerRun } from '../features/manager/autoRun.js';
import { appendGoalNotification } from '../infra/goals/notifications.js';
import { GoalStore } from '../infra/goals/store.js';
import { answerGoalQuestion, escalateGoalQuestion, setGoalQuestionRoute, withdrawPendingGoalQuestions } from '../infra/goals/questions.js';
import { GoalQuestionSchema } from '../infra/goals/schema.js';
import { sendSlackNotification } from '../shared/utils/slackWebhook.js';
import { goalId } from './helpers/goal-fixtures.js';
import { connectInMemory, resultText, saveGoal } from './helpers/mcp-scope-fixtures.js';

vi.mock('../features/manager/autoRun.js', () => ({ ensureManagerRun: vi.fn(async () => {}) }));
vi.mock('../shared/utils/slackWebhook.js', async (original) => ({
  ...await original<typeof import('../shared/utils/slackWebhook.js')>(),
  getSlackWebhookUrl: () => 'https://example.invalid/webhook',
  sendSlackNotification: vi.fn(async () => {}),
}));

const oldId = '0909a778-6678-4295-a465-9f9d39e9ff32';
const cId = 'fa5d35bb-ea59-4517-a23b-5548368fbdff';
const extraId = '550e8400-e29b-41d4-a716-446655440001';
const cOnly = { body: 'How should goal C resume?', options: ['Resume C', 'Keep C paused'] };
const both = {
  body: 'How should goal A finish and goal C resume?',
  options: ['Keep A paused and resume C', 'Finish A through formal reconciliation and keep C paused'],
  recommendation: 'Keep A paused and resume C',
};
const oldQuestion = GoalQuestionSchema.parse({
  id: oldId, body: both.body, recipient: 'human', status: 'pending', createdAt: '2026-11-24T05:20:43.000Z',
});
const cQuestion = GoalQuestionSchema.parse({
  id: cId, ...cOnly, recipient: 'human', status: 'pending', createdAt: '2026-11-24T08:20:56.000Z',
});
const extraQuestion = GoalQuestionSchema.parse({
  id: extraId, body: 'What should happen to goal D?', recipient: 'human', status: 'pending',
});

let cwd: string;
let store: GoalStore;
let connection: Awaited<ReturnType<typeof connectInMemory>>;

beforeEach(async () => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'takt-supersession-')));
  const config = join(cwd, 'config');
  const home = join(cwd, 'home');
  mkdirSync(config);
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('TAKT_CONFIG_DIR', config);
  vi.clearAllMocks();
  store = new GoalStore(cwd);
  connection = await connectInMemory(createTaktMcpServer({}, { allowedProjectRoot: cwd }));
});

afterEach(async () => {
  await connection.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await connection.client.callTool({ name, arguments: { cwd, goalId, ...args } });
  const message = resultText(result);
  let body: unknown;
  try { body = JSON.parse(message); } catch { body = message; }
  return { isError: result.isError === true, body };
}

const ask = (args: Record<string, unknown>) => call('takt_ask_goal_question', args);

function snapshot() {
  const path = join(cwd, '.takt', 'goals', goalId, 'goal.json');
  const { ino, mtimeNs } = statSync(path, { bigint: true });
  return { content: readFileSync(path, 'utf8'), ino, mtimeNs };
}

function expectNoSideEffects(before: ReturnType<typeof snapshot>) {
  expect(snapshot()).toEqual(before);
  expect(sendSlackNotification).not.toHaveBeenCalled();
  expect(ensureManagerRun).not.toHaveBeenCalled();
}

it('T1a closes the old question with the new A and C question in the same saved record', async () => {
  await saveGoal(cwd, { questions: [oldQuestion] });
  expect(await ask({ ...both, supersedes: [oldId] })).toEqual({
    isError: false, body: {
      result: 'created', questionId: expect.any(String), questionStatus: 'pending',
      recipient: 'human', questionType: 'routine', supersededQuestionIds: [oldId],
    },
  });
  const saved = await store.get(goalId);
  const successor = saved.questions?.at(-1);
  expect(successor).toMatchObject({ ...both, status: 'pending' });
  expect(saved.questions?.[0]).toMatchObject({
    status: 'withdrawn', withdrawalReason: `Superseded by question ${successor?.id}`,
    withdrawnAt: successor?.createdAt,
  });
  expect(saved.notifications).toHaveLength(1);
  expect(sendSlackNotification).toHaveBeenCalledTimes(1);
  expect(ensureManagerRun).toHaveBeenCalledTimes(1);
});

it.each(['T1b', 'T2'])('%s keeps the A decision pending when the C-only question is already present', async (scenario) => {
  await saveGoal(cwd, {
    questions: [oldQuestion, cQuestion],
    workLog: scenario === 'T2' ? [{
      id: extraId, summary: 'A later human instruction only covers goal C: handle reopening in item 60 and leave C paused.',
      recordedAt: '2026-12-04T09:26:04.000Z',
    }] : [],
  });
  const before = snapshot();
  expect(await ask({ ...cOnly, supersedes: [oldId] })).toMatchObject({
    isError: true, body: { result: 'refused', cause: 'identical_pending_exists', existingQuestionId: cId },
  });
  expectNoSideEffects(before);
  expect((await store.get(goalId)).questions?.find(({ id }) => id === oldId)?.status).toBe('pending');
});

it.each([
  ['human to director', 'human', 'director', 'routine'],
  ['director to human', 'director', 'human', 'routine'],
  ['escalated to human', 'director', 'human', 'unsure'],
] as const)('19(e) reports the current successor after %s without side effects', async (_, initial, recipient, questionType) => {
  await saveGoal(cwd, { questionRoute: initial, questions: [{ ...oldQuestion, recipient: initial }] });
  const input = { ...both, body: `Updated: ${both.body}`, questionType: 'routine', supersedes: [oldId] };
  const created = await ask(input);
  expect(created).toMatchObject({ isError: false, body: { result: 'created' } });
  const successor = (await store.get(goalId)).questions?.at(-1);
  if (successor === undefined) throw new Error('Expected saved successor');
  await store.update(goalId, (goal) => questionType === 'unsure'
    ? escalateGoalQuestion(goal, successor.id) : setGoalQuestionRoute(goal, recipient));
  vi.clearAllMocks();
  const before = snapshot();
  expect(await ask(input)).toEqual({
    isError: false, body: {
      result: 'existing_supersession', questionId: successor.id, questionStatus: 'pending',
      recipient, questionType, supersededQuestionIds: [oldId],
    },
  });
  expectNoSideEffects(before);
});

it('19(f) returns the actual subset and mixed target states as JSON errors without side effects', async () => {
  await saveGoal(cwd, { questions: [oldQuestion, cQuestion, extraQuestion] });
  expect(await ask({ ...both, supersedes: [oldId, cId] })).toMatchObject({
    isError: false, body: { result: 'created' },
  });
  const successor = (await store.get(goalId)).questions?.at(-1);
  vi.clearAllMocks();
  const before = snapshot();
  expect(await ask({ ...both, supersedes: [oldId] })).toMatchObject({
    isError: true, body: {
      result: 'refused', cause: 'target_set_mismatch', successorId: successor?.id,
      actualTargetIds: [oldId, cId], requestedTargetIds: [oldId],
    },
  });
  expect(await ask({ ...both, supersedes: [oldId, cId, extraId] })).toMatchObject({
    isError: true, body: { result: 'refused', cause: 'mixed_target_states', targets: [
      { questionId: oldId, status: 'withdrawn', supersessionCandidate: successor?.id },
      { questionId: cId, status: 'withdrawn', supersessionCandidate: successor?.id },
      { questionId: extraId, status: 'pending' },
    ] },
  });
  expectNoSideEffects(before);
});

it('still saves, sends and starts the manager for a normal question', async () => {
  await saveGoal(cwd);
  expect(await ask(cOnly)).toEqual({ isError: false, body: { questionId: expect.any(String) } });
  const saved = await store.get(goalId);
  expect(saved.questions).toHaveLength(1);
  expect(saved.notifications).toHaveLength(1);
  expect(sendSlackNotification).toHaveBeenCalledTimes(1);
  expect(ensureManagerRun).toHaveBeenCalledTimes(1);
});

it.each(['existing_supersession', 'refused'])('does not send another writer’s notification on %s', async (outcome) => {
  await saveGoal(cwd, { questions: [oldQuestion] });
  const input = { ...both, supersedes: [oldId] };
  expect(await ask(input)).toMatchObject({ body: { result: 'created' } });
  vi.clearAllMocks();
  const before = await store.get(goalId);
  let afterOtherWrite: ReturnType<typeof snapshot> | undefined;
  vi.spyOn(GoalStore.prototype, 'get').mockImplementationOnce(async () => {
    // Save between goalWrite's initial read and the locked question update.
    await store.update(goalId, (goal) => appendGoalNotification(
      goal, { kind: 'question', body: 'Saved by a different operation' },
      { question: true, blocked: false, awaiting_merge: false, completed: false, progress: false, custom: false },
    ));
    afterOtherWrite = snapshot();
    return before;
  });
  const args = outcome === 'refused' ? { ...input, body: 'Different materials' } : input;
  expect(await ask(args)).toMatchObject({ isError: outcome === 'refused', body: { result: outcome } });
  expect(afterOtherWrite).toBeDefined();
  expect(snapshot()).toEqual(afterOtherWrite);
  expect((await store.get(goalId)).notifications).toHaveLength(2);
  expect(sendSlackNotification).not.toHaveBeenCalled();
  expect(ensureManagerRun).not.toHaveBeenCalled();
});

it('19(a) refuses to replace an answered question', async () => {
  await saveGoal(cwd, { questions: [oldQuestion] });
  await store.update(goalId, (goal) => answerGoalQuestion(goal, oldId, 'Keep A paused', 'mcp', 'human'));
  const before = snapshot();
  expect(await ask({ ...both, supersedes: [oldId] })).toMatchObject({
    isError: true, body: { result: 'refused', cause: 'answered' },
  });
  expectNoSideEffects(before);
});

it('19(a, b, d) blocks answers and competing replacements of a closed target and reports an older link', async () => {
  await saveGoal(cwd, { questions: [oldQuestion] });
  const input = { ...both, supersedes: [oldId] };
  expect(await ask(input)).toMatchObject({ body: { result: 'created' } });
  const successor = (await store.get(goalId)).questions?.at(-1);
  if (successor === undefined) throw new Error('Expected successor');
  expect(await ask({ ...input, body: 'Try a different replacement' })).toMatchObject({
    isError: true, body: { cause: 'materials_mismatch' },
  });
  expect(await call('takt_answer_goal_question', { questionId: oldId, answer: { text: 'Too late' } })).toMatchObject({
    isError: true, body: expect.stringContaining('Question is not awaiting an answer'),
  });
  expect(await ask({ ...cOnly, body: 'A and C have changed again', supersedes: [successor.id] })).toMatchObject({
    body: { result: 'created' },
  });
  vi.clearAllMocks();
  const before = snapshot();
  expect(await ask(input)).toMatchObject({
    isError: false, body: { result: 'existing_supersession', questionId: successor.id, questionStatus: 'withdrawn' },
  });
  expectNoSideEffects(before);
});

it.each([
  ['completed', 'Goal is finished. New questions cannot be added.'],
  ['aborted', 'Goal is aborted. Work cannot continue for this goal.'],
] as const)('19(g) refuses a retry after the goal is %s', async (end, message) => {
  await saveGoal(cwd, { questions: [oldQuestion] });
  const input = { ...both, supersedes: [oldId] };
  expect(await ask(input)).toMatchObject({ body: { result: 'created' } });
  await store.update(goalId, (goal) => ({
    ...withdrawPendingGoalQuestions(goal, 'Goal ended', new Date().toISOString()),
    ...(end === 'completed' ? {
      status: end,
      completion: {
        goalBranch: goal.branch, goalSha: 'a'.repeat(40), targetBranch: goal.integrationBranch,
        targetSha: 'b'.repeat(40), summary: 'Goal finished', instructions: [],
        changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
      },
    } : { executionStatus: end }),
  }));
  vi.clearAllMocks();
  const before = snapshot();
  expect(await ask(input)).toEqual({ isError: true, body: expect.stringContaining(message) });
  expectNoSideEffects(before);
});
