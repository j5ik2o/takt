import { beforeEach, expect, it, vi } from 'vitest';
import { getLabel } from '../shared/i18n/index.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import type { GoalQuestion } from '../infra/goals/schema.js';
import { formatGoalNotification, formatGoalQuestionNotification, formatIntegratedWorkNotification, formatStandaloneQuestionNotification, managerTurnFailureNotification } from '../infra/goals/notifications.js';
import { containsSlackPrBodyCommand, slackLinks } from '../shared/utils/slackText.js';
const doubles = vi.hoisted(() => ({ config: vi.fn(), language: vi.fn(), webhook: vi.fn(), send: vi.fn() }));
vi.mock('../infra/config/managerConfig.js', () => ({ resolveManagerConfig: doubles.config }));
vi.mock('../infra/config/resolveConfigValue.js', async (original) => ({
  ...await original<typeof import('../infra/config/resolveConfigValue.js')>(), resolveConfigValue: doubles.language,
}));
vi.mock('../shared/utils/slackWebhook.js', () => ({ getSlackWebhookUrl: doubles.webhook, sendSlackNotification: doubles.send }));
import { resolveManagerNotificationOptions, sendSavedGoalNotifications } from '../features/manager/notifications.js';
import * as managerNotifications from '../features/manager/notifications.js';
type StandaloneNotification = { webhookUrl: string; language: string; project: string };
// The #247 fix splits standalone delivery into these two functions. The cast lets the test type check pass before they exist.
const standalone = managerNotifications as unknown as {
  resolveStandaloneQuestionNotification(cwd: string): StandaloneNotification | undefined;
  sendStandaloneQuestionNotification(notification: StandaloneNotification, question: GoalQuestion): Promise<void>;
};
const policy = { question: true, awaiting_merge: true, completed: true, progress: true, blocked: true, custom: true };
beforeEach(() => {
  vi.resetAllMocks();
  doubles.config.mockReturnValue({ notifications: policy, mainMerge: 'approve', preserveGoalWorktree: false });
  doubles.webhook.mockReturnValue('https://example.test/secret');
  doubles.language.mockReturnValue('ja');
});
const notice = { id: '650e8400-e29b-41d4-a716-446655440001', kind: 'custom' as const, body: 'saved notice', recordedAt: '2026-10-08T00:00:00Z' };

it.each(['ja', 'en'] as const)('formats a standalone question with the same %s details and guidance as a goal question', (language) => {
  const question: GoalQuestion = { id: notice.id, recipient: 'human', status: 'pending', body: 'Which output format?',
    options: ['CSV', 'JSON', 'TSV', 'XML', 'YAML', 'Parquet'], recommendation: 'CSV'.repeat(100) };
  const before = structuredClone(question);
  const goal = { ...goalRecord(), questions: [question] };
  const goalText = formatGoalNotification(goal, { kind: 'question', body: formatGoalQuestionNotification(question, language) }, language, 'project').split('\n');
  const standaloneText = formatStandaloneQuestionNotification(question, language, 'project').split('\n');
  expect(standaloneText[0]).toContain('Manager｜');
  expect(standaloneText[0]).toContain('project');
  expect(standaloneText).toContain(question.body);
  expect(standaloneText).toContain(getLabel('manager.slack.inquiryId', language, { id: question.id }));
  const [heading, ...questionLines] = standaloneText;
  expect(goalText).toEqual([heading, '', goal.objective, ...questionLines]);
  expect(question).toEqual(before);
});

it('awaits standalone question delivery using the policy and language of its repository', async () => {
  const question: GoalQuestion = { id: notice.id, recipient: 'human', status: 'pending', body: 'Which goal?' };
  let delivered!: () => void;
  const pending = new Promise<void>((resolve) => { delivered = resolve; });
  doubles.send.mockReturnValue(pending);
  const notification = standalone.resolveStandaloneQuestionNotification('/work/selected');
  expect(notification).toEqual({ webhookUrl: 'https://example.test/secret', language: 'ja', project: 'selected' });
  expect(doubles.send).not.toHaveBeenCalled();
  const sending = standalone.sendStandaloneQuestionNotification(notification!, question);
  expect(doubles.config).toHaveBeenCalledExactlyOnceWith('/work/selected');
  expect(doubles.language).toHaveBeenCalledExactlyOnceWith('/work/selected', 'language');
  expect(doubles.send).toHaveBeenCalledExactlyOnceWith('https://example.test/secret', formatStandaloneQuestionNotification(question, 'ja', 'selected'));
  const finished = vi.fn();
  void sending.then(finished);
  await Promise.resolve();
  expect(finished).not.toHaveBeenCalled();
  delivered();
  await sending;
  expect(finished).toHaveBeenCalledOnce();
});

it.each(['disabled', 'no webhook'] as const)('skips standalone notification delivery when %s', (condition) => {
  if (condition === 'disabled') doubles.config.mockReturnValue({ notifications: { ...policy, question: false }, mainMerge: 'approve' });
  else doubles.webhook.mockReturnValue(undefined);
  expect(standalone.resolveStandaloneQuestionNotification('/project')).toBeUndefined();
  expect(doubles.language).not.toHaveBeenCalled();
  expect(doubles.send).not.toHaveBeenCalled();
});

it('resolves notification switches and webhook once at the operation boundary', () => {
  expect(resolveManagerNotificationOptions('/project')).toEqual({ policy, mainMerge: 'approve', preserveGoalWorktree: false, webhookUrl: 'https://example.test/secret' });
  expect(doubles.config).toHaveBeenCalledExactlyOnceWith('/project');
  expect(doubles.webhook).toHaveBeenCalledOnce();
});
it('awaits delivery of newly saved notifications without resending existing ones', async () => {
  const previous = { ...goalRecord(), notifications: [notice] };
  const current = { ...previous, notifications: [notice, { ...notice, id: '650e8400-e29b-41d4-a716-446655440002' }] };
  await sendSavedGoalNotifications('/project', previous, current, 'https://example.test/secret');
  expect(doubles.send).toHaveBeenCalledExactlyOnceWith('https://example.test/secret', expect.stringContaining('saved notice'));
  expect(doubles.config).not.toHaveBeenCalled();
  expect(doubles.webhook).not.toHaveBeenCalled();
});
it('skips Slack delivery with no webhook while retaining saved notifications', async () => {
  await sendSavedGoalNotifications('/project', goalRecord(), { ...goalRecord(), notifications: [notice] }, undefined);
  expect(doubles.send).not.toHaveBeenCalled();
});

it.each([
  { kind: 'blocked' as const, severity: 'error' as const },
  { kind: 'blocked' as const, severity: 'warning' as const },
  { kind: 'blocked' as const, severity: undefined },
  { kind: 'custom' as const, severity: 'error' as const },
  { kind: 'completed' as const, severity: undefined },
])('escapes mentions while preserving links in saved $kind notices (severity=$severity)', async ({ kind, severity }) => {
  const body = '<@U012AB3CD> <!channel> <https://example.test|details> [Docs](https://example.test/docs)';
  const current = { ...goalRecord(), notifications: [{ ...notice, kind, severity, body }] };

  await sendSavedGoalNotifications('/project', goalRecord(), current, 'https://example.test/secret');

  expect(doubles.send).toHaveBeenCalledExactlyOnceWith('https://example.test/secret', expect.stringContaining(
    '&lt;@U012AB3CD> &lt;!channel> <https://example.test|details> <https://example.test/docs|Docs>',
  ));
  expect(doubles.send.mock.calls[0]![1]).not.toMatch(/<[@!]/u);
  expect(current.notifications[0]!.body).toBe(body);
});

it.each(['ja', 'en'] as const)('escapes only the %s turn failure webhook after a locale change while preserving the saved body and TUI text', async (language) => {
  doubles.language.mockReturnValue(language);
  const reason = 'failed <@U012AB3CD> <!channel> <https://example.test|details>';
  const previous = goalRecord();
  const storedLanguage = language === 'ja' ? 'en' : 'ja';
  const failure = { ...notice, ...managerTurnFailureNotification(previous.id, new Error(reason), storedLanguage) };
  const current = { ...previous, notifications: [failure] };
  const before = structuredClone(current);
  const tuiText = formatGoalNotification(current, failure, language, 'project', 'tui');

  await sendSavedGoalNotifications('/project', previous, current, 'https://example.test/secret');

  expect(doubles.send).toHaveBeenCalledExactlyOnceWith('https://example.test/secret',
    formatGoalNotification(current, failure, language, 'project').replace(/<(?=[@!])/gu, '&lt;'));
  expect(doubles.send.mock.calls[0]![1]).toContain('failed &lt;@U012AB3CD> &lt;!channel> <https://example.test|details>');
  expect(current).toEqual(before);
  expect(failure.body).toContain(reason);
  expect(formatGoalNotification(current, failure, language, 'project', 'tui')).toBe(tuiText);
  expect(tuiText).toContain(reason);
});

it.each(['ja', 'en'] as const)('delivers %s text with the repository or workspace name resolved from cwd', async (language) => {
  doubles.language.mockReturnValue(language);
  const current = { ...goalRecord(), notifications: [notice] };
  const before = structuredClone(current);
  await sendSavedGoalNotifications('/work/customer-workspace', goalRecord(), current, 'https://example.test/secret');
  expect(doubles.send).toHaveBeenCalledOnce();
  const [url, text] = doubles.send.mock.calls[0]! as [string, string];
  expect(url).toBe('https://example.test/secret');
  const lines = text.split('\n');
  expect(lines[0]).toContain('customer-workspace');
  expect(lines[0]).toMatch(language === 'ja' ? /お知らせ|通知/u : /notification|update/iu);
  expect(lines[0]).toContain(current.objective);
  expect(text).not.toContain(current.id.slice(0, 8));
  expect(lines).toContain(notice.body);
  expect(current).toEqual(before);
});

it('delivers the saved human question with localized details with its saved ID and answer guidance', async () => {
  const question = { id: '650e8400-e29b-41d4-a716-446655440003', body: '出力形式はどれですか',
    options: ['CSV', 'JSON'], recommendation: 'CSV', recipient: 'human' as const, status: 'pending' as const };
  const current = { ...goalRecord(), questions: [question], notifications: [{ ...notice,
    kind: 'question' as const, body: `${question.id}: ${question.body}\nOptions: CSV, JSON\nRecommendation: CSV` }] };
  await sendSavedGoalNotifications('/work/customer-export', goalRecord(), current, 'https://example.test/secret');
  expect(doubles.send).toHaveBeenCalledOnce();
  const text = doubles.send.mock.calls[0]![1] as string;
  expect(text.split('\n')[0]).toContain('customer-export');
  expect(text).toContain(question.body);
  expect(text.split('\n')).toContain('1. CSV（推奨）');
  expect(text.split('\n')).toContain('2. JSON');
  const guidance = text.split('\n').filter((line) => /Ctrl\+R|\^R/u.test(line));
  expect(guidance).toHaveLength(1);
  expect(guidance[0]).toMatch(/Ctrl\+R|\^R/u);
  expect(guidance[0]).not.toContain(question.id);
  expect(text).toContain(question.id);
  expect(text).toContain('takt manager');
  expect(text).not.toMatch(/Options:|Recommendation:/u);
});

it.each([
  { language: 'ja' as const, status: 'pending' as const }, { language: 'en' as const, status: 'pending' as const },
  { language: 'ja' as const, status: 'answered' as const }, { language: 'en' as const, status: 'answered' as const },
  { language: 'ja' as const, status: 'withdrawn' as const }, { language: 'en' as const, status: 'withdrawn' as const },
])('delivers only five options for a $status question in $language and guides only pending answers', async ({ language, status }) => {
  doubles.language.mockReturnValue(language);
  const question: GoalQuestion = { id: '650e8400-e29b-41d4-a716-446655440003', body: 'Which output format?',
    options: ['CSV', 'JSON', 'TSV', 'XML', 'YAML', 'Parquet'], recipient: 'human', status,
    ...(status === 'answered' ? { answer: { answeredBy: 'human' as const, text: 'CSV', source: 'tui' as const, answeredAt: '2026-10-08T00:00:00Z' } } : {}),
  };
  const current = { ...goalRecord(), questions: [question], notifications: [{ ...notice,
    kind: 'question' as const, body: formatGoalQuestionNotification(question, language) }] };
  const before = structuredClone(current);
  await sendSavedGoalNotifications('/work/customer-export', goalRecord(), current, 'https://example.test/secret');
  expect(doubles.send).toHaveBeenCalledOnce();
  const lines = (doubles.send.mock.calls[0]![1] as string).split('\n');
  expect(lines.filter((line) => /^\d+\. /u.test(line))).toEqual(question.options!.slice(0, 5).map((option, index) => `${index + 1}. ${option}`));
  expect(lines).toContain(getLabel('manager.notificationMoreOptions', language, { count: '1' }));
  const guidance = lines.filter((line) => /Ctrl\+R|\^R/u.test(line));
  expect(guidance).toHaveLength(status === 'pending' ? 1 : 0);
  if (status === 'pending') {
    expect(guidance[0]).toMatch(/Ctrl\+R|\^R/u);
    expect(guidance[0]).not.toContain(question.id);
  }
  expect(current).toEqual(before);
});

it.each([
  { language: 'ja' as const, kind: 'blocked' as const }, { language: 'en' as const, kind: 'blocked' as const },
  { language: 'ja' as const, kind: 'custom' as const }, { language: 'en' as const, kind: 'custom' as const },
])('delivers a shortened $kind body with $language guidance while keeping the saved body complete', async ({ language, kind }) => {
  doubles.language.mockReturnValue(language);
  const reason = language === 'ja' ? '認証に失敗しました。' : 'Authentication failed.';
  const action = language === 'ja' ? '検証用の認証情報を更新してください。' : 'Update test credentials.';
  const body = `${reason}\n${'x'.repeat(620)}\n${action}`;
  const current = { ...goalRecord(), notifications: [{ ...notice, kind, body }] };
  const before = structuredClone(current);

  await sendSavedGoalNotifications('/work/customer-export', goalRecord(), current, 'https://example.test/secret');

  expect(doubles.send).toHaveBeenCalledOnce();
  const [url, text] = doubles.send.mock.calls[0]! as [string, string];
  expect(url).toBe('https://example.test/secret');
  expect(current).toEqual(before);
  const lines = text.split('\n');
  expect(lines[0]).toContain('customer-export');
  expect(lines.slice(2, 4).join('\n')).toBe(`${reason}\n${'x'.repeat(599 - reason.length - 1)}…`);
  const guidance = lines.slice(4).join('\n');
  if (kind === 'custom') expect(guidance).toMatch(language === 'ja' ? /会話.*作業状態/u : /conversation.*work state/iu);
  expect(guidance).not.toMatch(/Ctrl\+N|\^N/u);
  if (kind === 'custom') expect(guidance).toContain('TUI');
  expect(guidance).toContain('takt manager');
  if (kind === 'custom') expect(guidance).toContain('customer-export');
});

// The #230 fix adds the optional third argument. A two-parameter function is assignable to this type before it exists.
const integratedWork: (purpose: string, language: 'ja' | 'en', keptClone?: { name: string } | { pathUnverified: true; ownershipUnverified?: true }) => string
  = formatIntegratedWorkNotification;
const keptCloneName = '20261129T0933-input-validation-0123456789abcdef';

it.each([
  { language: 'ja' as const, keptClone: { name: keptCloneName },
    expected: `「入力 検証」の作業を取り込みました。\n作業用クローンは、置き場の ${keptCloneName} に残しています。中身を確かめてから消してかまいません。` },
  { language: 'en' as const, keptClone: { name: keptCloneName },
    expected: `Integrated the work on “入力 検証”.\nIts work clone is kept as ${keptCloneName} in the worktree directory. You may delete it after checking its contents.` },
  { language: 'ja' as const, keptClone: { pathUnverified: true as const },
    expected: '「入力 検証」の作業を取り込みました。\n作業用クローンの場所を確かめられなかったので、場所は書かずに、消さずに残したまま記録しました。' },
  { language: 'en' as const, keptClone: { pathUnverified: true as const },
    expected: 'Integrated the work on “入力 検証”.\nTAKT could not verify the work clone\'s location, so it kept the clone and recorded this without the location.' },
  { language: 'ja' as const, keptClone: { pathUnverified: true as const, ownershipUnverified: true as const },
    expected: '「入力 検証」の作業を取り込みました。\n作業用クローンがこのタスクの物だと確かめられなかったので、場所は書かずに、消さずに残したまま記録しました。' },
  { language: 'en' as const, keptClone: { pathUnverified: true as const, ownershipUnverified: true as const },
    expected: 'Integrated the work on “入力 検証”.\nTAKT could not confirm that the work clone belongs to this task, so it kept the clone and recorded this without the location.' },
])('formats the integration notice with the kept work clone in $language: $keptClone', ({ language, keptClone, expected }) => {
  expect(integratedWork('入力\n  検証', language, keptClone)).toBe(expected);
});

it.each([
  { language: 'ja' as const, expected: '「入力 検証」の作業を取り込みました。' },
  { language: 'en' as const, expected: 'Integrated the work on “入力 検証”.' },
])('keeps the $language integration notice to one sentence when no work clone is kept', ({ language, expected }) => {
  expect(integratedWork('入力\n  検証', language)).toBe(expected);
});

it.each([
  ['single-line title', 'Command failed: gh pr create --title fixture --body confidential pull request description'],
  ['multiline title with a managed body', 'Command failed: gh pr create --title First line\nSecond line'
    + ' --body <!-- takt:goal-pr:start -->\n\nconfidential pull request description\n\n<!-- takt:goal-pr:end --> --head goal-branch --base main\n'
    + 'GraphQL: repository not found'],
  ['multiline title and plain body', 'Command failed: gh pr create --title First line\nSecond line'
    + ' --body confidential pull request description\nBody continuation --head goal-branch\n'
    + 'GraphQL: repository not found'],
])('keeps an old raw command with %s in the saved goal while emitting only safe Slack status', async (_shape, command) => {
  const body = 'PR failed: ' + command;
  const current = { ...goalRecord(), notifications: [{ ...notice, kind: 'blocked' as const, body }] };
  await sendSavedGoalNotifications('/work/customer-export', goalRecord(), current, 'https://example.test/secret');
  expect(doubles.send).toHaveBeenCalledOnce();
  const sentText: string = doubles.send.mock.calls[0]![1];
  expect(sentText).toContain(getLabel('manager.slack.goalStatuses.blocked', 'ja'));
  expect(sentText).toContain(getLabel('manager.slack.failureDetailOmitted', 'ja'));
  expect(sentText).not.toMatch(/pr create|--body|confidential/iu);
  expect(current.notifications[0]?.body).toBe(body);
  expect(formatGoalNotification(current, current.notifications[0]!, 'ja', 'customer-export', 'tui')).toContain(body.split('\n', 1)[0]);
});

it('redacts actual PR body command failures and preserves prose about the flag on separate lines', () => {
  expect(containsSlackPrBodyCommand('Command failed: gh pr edit URL --body=private draft\npermission denied')).toBe(true);
  expect(containsSlackPrBodyCommand('Document gh pr create --draft.\nThe --body flag is optional in this example.')).toBe(false);
  expect(containsSlackPrBodyCommand('Command failed: gh pr create --draft\nFor details about the --body flag, check the docs.')).toBe(false);
  expect(containsSlackPrBodyCommand('Command failed: gh pr create --title fixture\nFor details about the --body flag, check the docs.')).toBe(false);
  expect(containsSlackPrBodyCommand('Document gh pr create --body at the command line.')).toBe(false);
});

it('converts links only outside inline code and fenced code samples', () => {
  const link = '[Docs](https://example.test)';
  const ticks = '`';
  const inline = ticks.repeat(2);
  const fence = ticks.repeat(3);
  const lines = [link, ticks + link + ticks, inline + link + inline, fence + 'md', link, fence + ticks, '~~~', link, '~~~', link];
  const text = slackLinks(lines.join('\n')).split('\n');
  expect(text).toEqual(['<https://example.test|Docs>', ...lines.slice(1, -1), '<https://example.test|Docs>']);
});
