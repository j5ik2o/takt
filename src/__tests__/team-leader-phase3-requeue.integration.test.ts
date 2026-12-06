/**
 * #378 (h): a rate limit on the Phase 3 judgment of a team_leader representative step stops the
 * task as rate limited, keeps the representative step as the resume point, and a Requeue from
 * that point runs the representative step again (decomposition, part, judgment) to completion.
 * Real task store, run metadata and engine; the mock provider replies in call order.
 * Model: specs/quint/phase3-rate-limit/ (`teamStopped`, `resumedAfterLimit`).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeAndCompleteTask } from '../features/tasks/execute/taskExecution.js';
import { invalidateAllResolvedConfigCache, invalidateGlobalConfigCache } from '../infra/config/index.js';
import { resetScenario, setMockScenario } from '../infra/mock/index.js';
import { TaskRunner } from '../infra/task/runner.js';
import { readRunMetaBySlug } from '../core/workflow/run/run-meta.js';
import type { ScenarioEntry } from '../infra/mock/types.js';

const PART = { id: 'part-1', title: 'API', instruction: 'Implement API' };

let projectDir: string;
let originalTaktConfigDir: string | undefined;
let originalMockCallLog: string | undefined;

function writeProject(): void {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-team-phase3-'));
  const globalConfigDir = path.join(projectDir, '.global-takt');
  fs.mkdirSync(globalConfigDir, { recursive: true });
  fs.writeFileSync(path.join(globalConfigDir, 'config.yaml'), 'language: en\nprovider: mock\n', 'utf-8');
  process.env.TAKT_CONFIG_DIR = globalConfigDir;
  const personaDir = path.join(projectDir, '.takt', 'facets', 'personas');
  fs.mkdirSync(personaDir, { recursive: true });
  fs.writeFileSync(path.join(personaDir, 'coder.md'), 'You are coder.', 'utf-8');
  fs.mkdirSync(path.join(projectDir, '.takt', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, '.takt', 'workflows', 'default.yaml'), [
    'name: default',
    'initial_step: implement',
    'max_steps: 10',
    'steps:',
    '  - name: implement',
    '    persona: coder',
    '    instruction: Implement',
    '    team_leader: { max_parts: 1 }',
    '    rules:',
    '      - condition: needs_fix',
    '        next: fix',
    '      - condition: approved',
    '        next: COMPLETE',
    '  - name: fix',
    '    persona: coder',
    '    instruction: Fix',
    '    rules:',
    '      - condition: when(true)',
    '        next: COMPLETE',
  ].join('\n'), 'utf-8');
}

function teamLeaderAttempt(judgment: ScenarioEntry): ScenarioEntry[] {
  return [
    { status: 'done', content: 'decomposed', structuredOutput: { parts: [PART] } },
    { status: 'done', content: 'API implemented' },
    { status: 'done', content: 'enough', structuredOutput: { done: true, reasoning: 'enough', parts: [] } },
    judgment,
  ];
}

function startedPersonas(logPath: string): string[] {
  return fs.readFileSync(logPath, 'utf-8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; personaName: string })
    .filter((entry) => entry.event === 'start')
    .map((entry) => entry.personaName);
}

function previousResponseSnapshots(runSlug: string): string[] {
  const dir = path.join(projectDir, '.takt', 'runs', runSlug, 'context', 'previous_responses');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.startsWith('implement.')) : [];
}

describe('team_leader Phase 3 rate limit and Requeue (#378)', () => {
  beforeEach(() => {
    originalTaktConfigDir = process.env.TAKT_CONFIG_DIR;
    originalMockCallLog = process.env.TAKT_MOCK_CALL_LOG;
    resetScenario();
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
    writeProject();
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    if (originalTaktConfigDir === undefined) delete process.env.TAKT_CONFIG_DIR;
    else process.env.TAKT_CONFIG_DIR = originalTaktConfigDir;
    if (originalMockCallLog === undefined) delete process.env.TAKT_MOCK_CALL_LOG;
    else process.env.TAKT_MOCK_CALL_LOG = originalMockCallLog;
  });

  it('stops at the representative step and resumes it after a Requeue', async () => {
    const runner = new TaskRunner(projectDir);
    runner.addTask('Implement the API', { workflow: 'default' });
    const firstLog = path.join(projectDir, 'first-calls.ndjson');
    fs.writeFileSync(firstLog, '', 'utf-8');
    process.env.TAKT_MOCK_CALL_LOG = firstLog;
    setMockScenario(teamLeaderAttempt({ status: 'rate_limited', content: '', error: 'weekly limit reached' }));

    const firstSucceeded = await executeAndCompleteTask(
      runner.claimNextTasks(1)[0]!, runner, projectDir, { provider: 'mock' }, { outputMode: 'silent' },
    );

    expect(firstSucceeded).toBe(false);
    const failed = runner.listAllTaskItems().find((item) => item.kind === 'failed');
    if (failed?.runSlug === undefined) throw new Error('Expected a failed task with its run');
    const meta = readRunMetaBySlug(projectDir, failed.runSlug);
    expect(meta?.resumePoint?.stack.map((entry) => entry.step)).toEqual(['implement']);
    expect(JSON.stringify(failed.failure ?? {})).not.toContain('rule_no_match');
    expect(JSON.stringify(failed.failure ?? {})).toContain('rate limit');
    expect(previousResponseSnapshots(failed.runSlug)).toEqual([]);
    expect(startedPersonas(firstLog)).toHaveLength(4);

    runner.requeueTask(failed.name, ['failed'], { resumePoint: meta!.resumePoint });
    const secondLog = path.join(projectDir, 'second-calls.ndjson');
    fs.writeFileSync(secondLog, '', 'utf-8');
    process.env.TAKT_MOCK_CALL_LOG = secondLog;
    setMockScenario(teamLeaderAttempt({
      status: 'done',
      content: 'approved',
      structuredOutput: { step: 2, reason: 'approved' },
    }));

    const secondSucceeded = await executeAndCompleteTask(
      runner.claimNextTasks(1)[0]!, runner, projectDir, { provider: 'mock' }, { outputMode: 'silent' },
    );

    expect(secondSucceeded).toBe(true);
    expect(startedPersonas(secondLog)).toEqual(startedPersonas(firstLog));
    const completed = runner.listAllTaskItems().find((item) => item.name === failed.name);
    expect(completed?.kind).toBe('completed');
  });
});
