import { callAgy, type AgyCallOptions } from '../agy/index.js';
import { resolveAgyCliPath } from '../config/index.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import type { AgentResponse } from '../../core/models/index.js';
import {
  assertOutputSchema,
  type AgentSetup,
  type Provider,
  type ProviderAgent,
  type ProviderCallOptions,
} from './types.js';

const log = createLogger('agy-provider');
const AGY_DEFAULT_MODEL = 'gemini-4-neon-medium';

function toAgyOptions(options: ProviderCallOptions, systemPrompt?: string): AgyCallOptions {
  const agyOptions = options.providerOptions?.agy;
  if (options.allowedTools && options.allowedTools.length > 0) {
    log.info('agy provider does not support allowedTools; ignoring');
  }
  if (options.maxTurns !== undefined) {
    log.info('agy provider does not support maxTurns; ignoring');
  }

  return {
    cwd: options.cwd,
    abortSignal: options.abortSignal,
    sessionId: options.sessionId,
    model: options.model ?? AGY_DEFAULT_MODEL,
    effort: options.effort ?? agyOptions?.effort,
    agent: agyOptions?.agent,
    systemPrompt,
    permissionMode: options.permissionMode,
    internalAgentIsolation: options.internalAgentIsolation,
    bypassPermissions: options.bypassPermissions,
    sandbox: agyOptions?.sandbox,
    allowUnsandboxedCommands: agyOptions?.allowUnsandboxedCommands,
    printTimeoutMs: agyOptions?.printTimeoutMs,
    addDirs: agyOptions?.addDirs,
    denyRules: agyOptions?.permissions?.deny,
    readonlyFileReadPaths: options.readonlyFileReadPaths,
    outputSchema: options.outputSchema,
    imageAttachments: options.imageAttachments,
    onStream: options.onStream,
    onActivity: options.onActivity,
    agyCliPath: resolveAgyCliPath(),
    childProcessEnv: options.childProcessEnv,
    preparedMcp: options.preparedMcp,
  };
}

async function runAgyAgent(
  name: string,
  prompt: string,
  options: ProviderCallOptions,
  systemPrompt?: string,
): Promise<AgentResponse> {
  try {
    return await callAgy(name, prompt, toAgyOptions(options, systemPrompt));
  } catch (error) {
    const message = `agy provider call failed: ${getErrorMessage(error)}`;
    return {
      persona: name,
      status: 'error',
      content: message,
      error: message,
      timestamp: new Date(),
      sessionId: options.sessionId,
    };
  }
}

export class AgyProvider implements Provider {
  readonly supportsStructuredOutput = true;
  readonly supportsIsolatedStructuredExecution = true;
  readonly supportsNativeImageInput = false;
  // `agy` has no per-invocation MCP flag; MCP servers cannot be injected, so
  // workflow MCP assignments fail fast instead of being silently dropped.
  readonly supportedMcpTransports: ReadonlySet<'stdio' | 'sse' | 'http'> = new Set();
  readonly supportsStrictMcpConfig = false;

  getRuntimeInstructions(): string | null {
    return null;
  }

  keepsAllowedToolWithoutEdit(_tool: string): boolean {
    return true;
  }

  setup(config: AgentSetup): ProviderAgent {
    return {
      call: (prompt: string, options: ProviderCallOptions): Promise<AgentResponse> =>
        runAgyAgent(config.name, prompt, options, config.systemPrompt),
    };
  }

  setupIsolatedStructured(config: AgentSetup): ProviderAgent {
    return {
      call: (prompt: string, options: ProviderCallOptions): Promise<AgentResponse> => {
        let isolatedOptions: ProviderCallOptions;
        try {
          isolatedOptions = {
            ...options,
            outputSchema: assertOutputSchema(options.outputSchema, 'agy'),
            sessionId: undefined,
            internalAgentIsolation: 'strict-readonly',
          };
        } catch (error) {
          return Promise.reject(error);
        }
        return runAgyAgent(config.name, prompt, isolatedOptions, config.systemPrompt);
      },
    };
  }
}
