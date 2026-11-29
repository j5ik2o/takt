import { inspectDeepSeekHarnessInstallation, installDeepSeekHarness } from '../deepseek-harness/managed-package.js';
import { warnStaleProvider } from './messages.js';
export { warnStaleProvider } from './messages.js';
import { importManagedModules, inspectManagedProvider, installManagedSdk, type ManagedInstallOptions, type ManagedProviderInstallation } from './package.js';
import type { ManagedProvider } from './definitions.js';

export class ManagedProviderInstallRequiredError extends Error {
  constructor(provider: ManagedProvider, cause?: unknown) {
    super(`Managed provider ${provider} is not installed, failed an integrity check, or failed to load. Run \`takt install ${provider}\`.`, { cause });
  }
}

export function inspectProviderInstallation(provider: ManagedProvider): Promise<ManagedProviderInstallation> {
  return provider === 'deepseek-harness' ? inspectDeepSeekHarnessInstallation() : inspectManagedProvider(provider);
}

export function installProvider(provider: ManagedProvider, options: ManagedInstallOptions): Promise<void> {
  return provider === 'deepseek-harness' ? installDeepSeekHarness(options) : installManagedSdk(provider, options);
}

export async function requireProviderInstallation(provider: ManagedProvider): Promise<ManagedProviderInstallation & { directory: string }> {
  const state = await inspectProviderInstallation(provider);
  if (state.state === 'missing' || state.directory === undefined) throw new ManagedProviderInstallRequiredError(provider, state.cause);
  if (state.state === 'stale') warnStaleProvider(provider);
  return { ...state, directory: state.directory };
}

interface ManagedModuleTypes {
  'claude-sdk': [typeof import('@anthropic-ai/claude-agent-sdk')];
  codex: [typeof import('@openai/codex-sdk')];
  opencode: [typeof import('@opencode-ai/sdk/v2'), typeof import('@opencode/client')];
  pi: [typeof import('@earendil-works/pi-coding-agent'), typeof import('@earendil-works/pi-ai')];
}

const E3_MESSAGE = 'Managed SDK failed to load although its recorded files passed the integrity check. The integrity check covers the files recorded in .ready.json at install time and checks them before they are launched or evaluated; other dependency modules and changes made after the check are not covered.';
const E5_MESSAGE = 'Managed SDK integrity check returned no verified path.';

export async function loadManagedSdk<P extends keyof ManagedModuleTypes>(provider: P): Promise<{ directory: string; modules: ManagedModuleTypes[P]; stale: boolean } & (P extends 'claude-sdk' ? { cliPath: string } : Record<never, never>)> {
  const state = await requireProviderInstallation(provider);
  if (!state.entries || state.entries.length === 0 || (provider === 'claude-sdk' && !state.cliPath)) {
    throw new ManagedProviderInstallRequiredError(provider, new Error(E5_MESSAGE));
  }
  let modules: Record<string, unknown>[];
  try {
    modules = await importManagedModules(provider, state.entries);
  } catch (cause) {
    throw new ManagedProviderInstallRequiredError(provider, new Error(E3_MESSAGE, { cause }));
  }
  const base = { directory: state.directory, modules: modules as ManagedModuleTypes[P], stale: state.state === 'stale' };
  return (provider === 'claude-sdk' ? { ...base, cliPath: state.cliPath as string } : base) as { directory: string; modules: ManagedModuleTypes[P]; stale: boolean } & (P extends 'claude-sdk' ? { cliPath: string } : Record<never, never>);
}
