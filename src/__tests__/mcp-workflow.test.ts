import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTaktWorkflow } from '../features/mcp/workflowOperations.js';
import { MCP_RESPONSE_MAX_BYTES, responseBytes } from '../features/mcp/response.js';
import {
  APPROVAL_PURPOSE_GET,
  brandCheckedCwd,
  runApprovalRequest,
} from '../features/mcp/scope/approval.js';
import { loadWorkflowByIdentifier } from '../infra/config/loaders/workflowResolver.js';
import { resolveWorkflowCallTarget } from '../infra/config/loaders/workflowCallResolver.js';
import type { WorkflowConfig } from '../core/models/index.js';
import { firstTextContent } from './helpers/mcp-content.js';

vi.mock('../infra/config/loaders/workflowResolver.js', () => ({
  loadWorkflowByIdentifier: vi.fn(),
  listWorkflows: vi.fn(() => []),
}));
vi.mock('../infra/config/loaders/workflowCallResolver.js', () => ({ resolveWorkflowCallTarget: vi.fn() }));

describe('workflow detail response', () => {
  let tempRoot: string;
  let projectDir: string;
  let globalConfigDir: string;
  let fakeHome: string;

  beforeAll(() => {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'takt-mcp-workflow-')));
    projectDir = join(tempRoot, 'project');
    globalConfigDir = join(tempRoot, 'takt-config');
    fakeHome = join(tempRoot, 'home');
    mkdirSync(join(projectDir, '.takt'), { recursive: true });
    mkdirSync(globalConfigDir, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
  });

  beforeEach(() => {
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('TAKT_CONFIG_DIR', globalConfigDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  async function callGetTaktWorkflow(workflow: string) {
    return runApprovalRequest('takt_get_workflow', undefined, async (issuer) => {
      const checkedCwd = brandCheckedCwd(projectDir);
      const target = {
        cwd: checkedCwd,
        allowedProjectRoot: checkedCwd,
        globalConfigDirectory: globalConfigDir,
      };
      const workflowApproval = issuer.issue('workflow', APPROVAL_PURPOSE_GET, target);
      const configApproval = issuer.issue('config', APPROVAL_PURPOSE_GET, target);
      return getTaktWorkflow(
        { cwd: projectDir, workflow },
        { allowedProjectRoot: projectDir, workflowApproval, configApproval },
      );
    });
  }

  it('bounds escaped and multibyte descriptions and marks omissions', async () => {
    const workflow: WorkflowConfig = {
      name: 'large', initialStep: 'work', maxSteps: 10, description: '\0日本語'.repeat(30000),
      steps: [{ name: 'work', description: '\0日本語'.repeat(30000), personaDisplayName: '', instruction: '',
        rules: [{ condition: { kind: 'when', expression: 'true' }, next: 'COMPLETE' }] }],
    };
    vi.mocked(loadWorkflowByIdentifier).mockReturnValue(workflow);
    const result = await callGetTaktWorkflow('large');
    expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    expect(responseBytes(result)).toBeLessThanOrEqual(MCP_RESPONSE_MAX_BYTES);
    const value = JSON.parse(firstTextContent(result.content));
    expect(value.truncated).toBe(true);
    expect(value.omissions).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'description' })]));
    expect(value.steps[0]).toMatchObject({ name: 'work', kind: 'agent' });
  });

  it('returns a tool error for an unknown workflow', async () => {
    vi.mocked(loadWorkflowByIdentifier).mockReturnValue(null);
    expect((await callGetTaktWorkflow('missing')).isError).toBe(true);
  });

  it.each(['missing', 'error'])('preserves step details when a call target resolution returns %s', async (failure) => {
    const workflow: WorkflowConfig = {
      name: 'parent', initialStep: 'child', maxSteps: 10, steps: [
        { name: 'child', kind: 'workflow_call', call: './child.yaml', description: 'Review the child work',
          personaDisplayName: '', instruction: '',
          rules: [{ condition: { kind: 'semantic', label: 'COMPLETE' }, next: 'finish' }] },
        { name: 'finish', personaDisplayName: '', instruction: '', description: 'Finish the work' },
      ],
    };
    vi.mocked(loadWorkflowByIdentifier).mockReturnValue(workflow);
    vi.mocked(resolveWorkflowCallTarget).mockImplementation(() => {
      if (failure === 'error') throw new Error('Cannot resolve child');
      return null;
    });

    const result = await callGetTaktWorkflow('parent');
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ steps: [
      { name: 'child', description: 'Review the child work', kind: 'workflow_call', rules: workflow.steps[0]?.rules,
        workflow_call: { call: './child.yaml', error: expect.any(String) } },
      { name: 'finish', description: 'Finish the work', kind: 'agent' },
    ] });
  });
});
