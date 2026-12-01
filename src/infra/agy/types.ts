import type { PermissionMode } from '../../core/models/index.js';
import type {
  InternalAgentIsolation,
  ProviderActivityCallback,
  StreamCallback,
} from '../../shared/types/provider.js';
import type { PreparedProviderMcp } from '../providers/mcp/types.js';
import type { ProviderImageAttachment } from '../providers/types.js';

/** Internal call options for the Antigravity CLI (`agy`) headless NDJSON provider. */
export interface AgyCallOptions {
  cwd: string;
  abortSignal?: AbortSignal;
  sessionId?: string;
  model?: string;
  effort?: string;
  /** Optional `--agent <name>` selection. */
  agent?: string;
  systemPrompt?: string;
  permissionMode?: PermissionMode;
  internalAgentIsolation?: InternalAgentIsolation;
  bypassPermissions?: boolean;
  /** Terminal sandbox toggle. Edit mode defaults to `true` (§7 ruling 2). */
  sandbox?: boolean;
  /** Explicit opt-in for host shell execution when `sandbox: false`. */
  allowUnsandboxedCommands?: boolean;
  /** Wall-clock limit passed as `--print-timeout <N>ms`. */
  printTimeoutMs?: number;
  /** Additional `--add-dir` directories supplied by the user. */
  addDirs?: readonly string[];
  /** Extra `permissions.deny` rules supplied by the user. */
  denyRules?: readonly string[];
  /** Files the caller explicitly authorizes for a read-only call. */
  readonlyFileReadPaths?: readonly string[];
  outputSchema?: Record<string, unknown>;
  imageAttachments?: readonly ProviderImageAttachment[];
  onStream?: StreamCallback;
  onActivity?: ProviderActivityCallback;
  agyCliPath?: string;
  childProcessEnv?: Readonly<Record<string, string>>;
  /** Provider-prepared MCP material (unsupported for agy; kept for adapter cleanup). */
  preparedMcp?: PreparedProviderMcp;
}
