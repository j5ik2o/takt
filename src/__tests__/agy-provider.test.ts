import { beforeEach, describe, expect, it } from 'vitest';
import {
  GlobalConfigSchema,
  ProjectConfigSchema,
  WorkflowStepRawSchema,
} from '../core/models/index.js';
import {
  ProviderPermissionProfilesSchema,
  ProviderTypeSchema,
  StepProviderOptionsSchema,
} from '../core/models/schema-base.js';
import { reportPhaseEventTools } from '../core/workflow/report-phase-tools.js';
import {
  EXEC_PROVIDERS,
  getSupportedExecEfforts,
  providerAllowsOmittedExecModel,
  providerSupportsExecEffort,
} from '../features/exec/configValidation.js';
import { createExecSessionContext } from '../features/exec/assistantSession.js';
import { normalizeProviderOptions } from '../infra/config/providerOptions.js';
import { ProviderRegistry, getProvider } from '../infra/providers/index.js';
import { createMcpAdapter } from '../infra/providers/mcp/index.js';
import {
  PROVIDER_TYPES,
  isProviderType,
  type ProviderType,
} from '../shared/types/provider.js';

const AGY_PROVIDER = 'agy' as ProviderType;
const DEFAULT_TEST_MODEL = 'gemini-4-neon-medium';

describe('AgyProvider registration, capabilities, schema, and wiring contracts (#315)', () => {
  beforeEach(() => {
    ProviderRegistry.resetInstance();
  });

  describe('Provider type and registry', () => {
    it('registers agy in PROVIDER_TYPES, isProviderType, and ProviderTypeSchema', () => {
      expect(PROVIDER_TYPES).toContain('agy');
      expect(isProviderType('agy')).toBe(true);
      expect(ProviderTypeSchema.parse('agy')).toBe('agy');
    });

    it('resolves AgyProvider via ProviderRegistry and getProvider("agy") with Phase 1 capability declarations', () => {
      const registryProvider = ProviderRegistry.getInstance().get(AGY_PROVIDER);
      const provider = getProvider(AGY_PROVIDER);

      expect(provider).toBe(registryProvider);
      expect(provider.supportsStructuredOutput).toBe(true);
      expect(provider.supportsIsolatedStructuredExecution).toBe(true);
      expect(provider.supportsNativeImageInput).toBe(false);
      expect(provider.supportedMcpTransports).toBeDefined();
      expect(provider.supportedMcpTransports?.size).toBe(0);
      expect(provider.supportsStrictMcpConfig).toBe(false);
      expect(typeof provider.setup).toBe('function');
      expect(typeof provider.setupIsolatedStructured).toBe('function');
    });

    it('returns a callable ProviderAgent from setup and setupIsolatedStructured', () => {
      const provider = getProvider(AGY_PROVIDER);
      const agent = provider.setup({ name: 'inspector', systemPrompt: 'Inspect assets.' });
      const isolated = provider.setupIsolatedStructured?.({ name: 'selector' });

      expect(typeof agent.call).toBe('function');
      expect(typeof isolated?.call).toBe('function');
    });
  });

  describe('MCP fail-fast contract', () => {
    it('fails fast when MCP servers are configured for agy', () => {
      const adapter = createMcpAdapter(AGY_PROVIDER);

      expect(() =>
        adapter.validate(
          {
            enabled: true,
            servers: {
              docs: {
                type: 'stdio',
                command: 'docs-mcp',
              },
            },
            serverNames: ['docs'],
            identity: 'docs',
          },
          { sourcePath: 'workflow.yaml' },
        ),
      ).toThrow(/agy/i);
    });

    it('allows empty or disabled MCP server configurations for agy', () => {
      const adapter = createMcpAdapter(AGY_PROVIDER);

      expect(() =>
        adapter.validate(
          {
            enabled: false,
            servers: {},
            serverNames: [],
            identity: '',
          },
          undefined,
        ),
      ).not.toThrow();
    });
  });

  describe('Report phase tools and exec validation', () => {
    it('declares reportPhaseEventTools("agy") as ["read_file"] only (C4/N4)', () => {
      expect(reportPhaseEventTools(AGY_PROVIDER)).toEqual(['read_file']);
    });

    it('enables agy in exec provider validation sets and matches AgyEffortSchema values', () => {
      expect(EXEC_PROVIDERS).toContain('agy');
      expect(providerAllowsOmittedExecModel(AGY_PROVIDER)).toBe(true);
      expect(providerSupportsExecEffort(AGY_PROVIDER, 'medium')).toBe(true);
      expect(providerSupportsExecEffort(AGY_PROVIDER, 'minimal')).toBe(false);
      expect(getSupportedExecEfforts(AGY_PROVIDER)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    });

    it('builds exec session provider options for agy effort without throwing Unreachable', () => {
      const ctx = createExecSessionContext(process.cwd(), {
        session: {
          provider: AGY_PROVIDER,
          model: DEFAULT_TEST_MODEL,
          effort: 'medium',
        },
        replan: { instruction: 'replan', knowledge: [], policy: [] },
        workers: [],
        reviews: [],
        loop: { smallThreshold: 2, largeThreshold: 4, maxSteps: 8 },
      });

      expect(ctx.providerType).toBe('agy');
      expect(ctx.providerOptions?.agy?.effort).toBe('medium');
    });
  });

  describe('Configuration schemas and providerOptions.agy normalization', () => {
    it('accepts agy_cli_path and default test model gemini-4-neon-medium in GlobalConfigSchema', () => {
      const parsed = GlobalConfigSchema.parse({
        provider: 'agy',
        model: DEFAULT_TEST_MODEL,
        agy_cli_path: '/custom/bin/agy',
      }) as Record<string, unknown>;

      expect(parsed.provider).toBe('agy');
      expect(parsed.model).toBe(DEFAULT_TEST_MODEL);
      expect(parsed.agy_cli_path).toBe('/custom/bin/agy');
    });

    it('accepts agy in ProviderPermissionProfilesSchema and ProjectConfigSchema, and rejects provider in WorkflowStepRawSchema', () => {
      const profiles = ProviderPermissionProfilesSchema.parse({
        agy: {
          default_permission_mode: 'readonly',
        },
      }) as Record<string, { default_permission_mode?: string }> | undefined;

      expect(profiles?.agy?.default_permission_mode).toBe('readonly');

      const project = ProjectConfigSchema.parse({
        provider: 'agy',
        model: DEFAULT_TEST_MODEL,
      });

      expect(project.provider).toBe('agy');
      expect(project.model).toBe(DEFAULT_TEST_MODEL);

      expect(() =>
        WorkflowStepRawSchema.parse({
          name: 'visual-check',
          provider: 'agy',
          model: DEFAULT_TEST_MODEL,
          instruction: 'Inspect the generated asset.',
        }),
      ).toThrow(/workflow YAML no longer accepts provider execution settings.*runtime\.yaml/i);
    });

    it('validates provider_options.agy fields and rejects unsupported effort values', () => {
      const parsed = StepProviderOptionsSchema.parse({
        agy: {
          effort: 'medium',
          agent: 'inspector',
          sandbox: true,
          allow_unsandboxed_commands: false,
          print_timeout_ms: 120_000,
          add_dirs: ['/tmp/inspection-assets'],
          permissions: {
            deny: ['command(rm -rf)'],
          },
          guards: {
            call_timeout_ms: 3_600_000,
          },
        },
      }) as Record<string, unknown> | undefined;

      expect(parsed?.agy).toEqual({
        effort: 'medium',
        agent: 'inspector',
        sandbox: true,
        allow_unsandboxed_commands: false,
        print_timeout_ms: 120_000,
        add_dirs: ['/tmp/inspection-assets'],
        permissions: {
          deny: ['command(rm -rf)'],
        },
        guards: {
          call_timeout_ms: 3_600_000,
        },
      });

      expect(() =>
        StepProviderOptionsSchema.parse({
          agy: {
            effort: 'minimal',
          },
        }),
      ).toThrow(/effort|minimal/i);

      expect(() =>
        StepProviderOptionsSchema.parse({
          agy: {
            effort: 'invalid-level',
          },
        }),
      ).toThrow(/effort|invalid-level/i);
    });

    it('normalizes raw provider_options.agy snake_case keys to camelCase', () => {
      const normalized = normalizeProviderOptions({
        agy: {
          effort: 'medium',
          agent: 'inspector',
          sandbox: false,
          allow_unsandboxed_commands: true,
          print_timeout_ms: 300_000,
          add_dirs: ['/tmp/assets'],
          permissions: {
            deny: ['command(git push)'],
          },
          guards: {
            call_timeout_ms: 1_800_000,
          },
        },
      } as never) as Record<string, unknown> | undefined;

      expect(normalized?.agy).toEqual({
        effort: 'medium',
        agent: 'inspector',
        sandbox: false,
        allowUnsandboxedCommands: true,
        printTimeoutMs: 300_000,
        addDirs: ['/tmp/assets'],
        permissions: {
          deny: ['command(git push)'],
        },
        guards: {
          callTimeoutMs: 1_800_000,
        },
      });
    });

    it('rejects unknown or double-nested keys in AgyProviderOptionsSchema (strict fail-fast)', async () => {
      const { StepProviderOptionsObjectSchema } = await import('../core/models/schema-base.js');

      expect(() =>
        StepProviderOptionsObjectSchema.parse({
          agy: {
            agy: {
              sandbox: true,
              allow_unsandboxed_commands: true,
            },
          },
        }),
      ).toThrow(/unrecognized/i);

      expect(() =>
        StepProviderOptionsObjectSchema.parse({
          agy: {
            effort: 'medium',
            sandbox: true,
            allow_unsandboxed_commands: true,
            add_dirs: ['/Users/example/.local/share/mise'],
          },
        }),
      ).not.toThrow();
    });
  });
});
