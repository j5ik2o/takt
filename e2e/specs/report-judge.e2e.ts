import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv, type IsolatedEnv } from '../helpers/isolated-env';
import { createTestRepo, type TestRepo } from '../helpers/test-repo';
import { runTakt } from '../helpers/takt-runner';
import { copyWorkflowFixtureToRepo } from '../helpers/local-workflow-fixture';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// E2E更新時は docs/testing/e2e.md も更新すること
describe('E2E: Report + Judge phases (mock)', () => {
  let isolatedEnv: IsolatedEnv;
  let testRepo: TestRepo;

  beforeEach(() => {
    isolatedEnv = createIsolatedEnv();
    testRepo = createTestRepo();
  });

  afterEach(() => {
    try {
      testRepo.cleanup();
    } catch {
      // best-effort
    }
    try {
      isolatedEnv.cleanup();
    } catch {
      // best-effort
    }
  });

  it('should complete with report and judge phases using mock scenario', () => {
    const workflowPath = copyWorkflowFixtureToRepo(
      testRepo.path,
      resolve(__dirname, '../fixtures/workflows/report-judge.yaml'),
    );
    const scenarioPath = resolve(__dirname, '../fixtures/scenarios/report-judge.json');

    const result = runTakt({
      args: [
        '--task', 'Create a short report and finish',
        '--workflow', workflowPath,
        '--provider', 'mock',
      ],
      cwd: testRepo.path,
      env: {
        ...isolatedEnv.env,
        TAKT_MOCK_SCENARIO: scenarioPath,
      },
      timeout: 240_000,
    });

    expect(result.exitCode).toBe(0);
  }, 240_000);

  it('should preview the report judgment and every subsequent step', () => {
    const workflowPath = resolve(testRepo.path, 'preview-report-judge.yaml');
    writeFileSync(workflowPath, `name: preview-report-judge
steps:
  - name: execute
    instruction: Prepare the preview report.
    output_contracts:
      report:
        - name: report.md
          format: report
    rules:
      - condition: Done
        next: finish
      - condition: Needs fix
        next: ABORT
  - name: finish
    instruction: Finish the preview workflow.
    rules:
      - condition: Done
        next: COMPLETE
`);

    const result = runTakt({
      args: ['--provider', 'mock', 'prompt', workflowPath],
      cwd: testRepo.path,
      env: isolatedEnv.env,
    });

    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    const expectedOutput = [
      'Step 1: execute',
      'Phase 1 (Main Execution)',
      'Phase 2 (Report Output)',
      'Phase 3 (Status Judgment)',
      '(The Phase 2 report goes here)',
      'Step 2: finish',
      'Phase 1 (Main Execution)',
      'Finish the preview workflow.',
    ];
    let offset = 0;
    for (const text of expectedOutput) {
      const index = result.stdout.indexOf(text, offset);
      expect(index, `Expected "${text}" after offset ${offset}\n${result.stdout}`).toBeGreaterThanOrEqual(offset);
      offset = index + text.length;
    }
  });
});
