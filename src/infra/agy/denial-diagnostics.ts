import { toRecord } from '../structured-cli-output.js';

type DiagnosticTool = 'shell' | 'read' | 'write' | 'edit';

export type LatestToolStep =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'known'; readonly tool: DiagnosticTool; readonly failed: boolean };

export type DeniedActionDiagnostic =
  | { readonly kind: 'generic' }
  | { readonly kind: 'known'; readonly tool: DiagnosticTool; readonly latestToolFailed: boolean };

const GENERIC_DIAGNOSTIC = { kind: 'generic' } as const satisfies DeniedActionDiagnostic;
const TOOL_LABELS: Record<DiagnosticTool, string> = {
  shell: 'shell command',
  read: 'read file',
  write: 'write file',
  edit: 'edit file',
};

function readTool(value: unknown): DiagnosticTool | undefined {
  switch (value) {
    case 'command':
    case 'run_command':
    case 'bash':
    case 'Bash':
    case 'shell':
      return 'shell';
    case 'read_file':
    case 'READ_FILE':
    case 'ReadFile':
      return 'read';
    case 'write_file':
    case 'WriteFile':
      return 'write';
    case 'edit_file':
    case 'EditFile':
      return 'edit';
    default:
      return undefined;
  }
}

function agreedTool(values: readonly unknown[]): DiagnosticTool | undefined {
  let tool: DiagnosticTool | undefined;
  for (const value of values) {
    if (value === undefined) continue;
    const match = readTool(value);
    if (match === undefined || (tool !== undefined && tool !== match)) return undefined;
    tool = match;
  }
  return tool;
}

export function readLatestToolStep(name: unknown, infoName: unknown, state: string): LatestToolStep {
  const tool = agreedTool([name, infoName]);
  if (tool === undefined || (state !== 'ERROR' && state !== 'DONE' && state !== 'ACTIVE')) {
    return { kind: 'unknown' };
  }
  return { kind: 'known', tool, failed: state === 'ERROR' };
}

export function readDeniedActionDiagnostic(
  deniedActions: unknown,
  latest: LatestToolStep | undefined,
): DeniedActionDiagnostic {
  if (!Array.isArray(deniedActions) || latest?.kind === 'unknown') return GENERIC_DIAGNOSTIC;

  let tool: DiagnosticTool | undefined;
  for (const value of deniedActions) {
    const entry = toRecord(value);
    const match = agreedTool([entry?.action, entry?.display_name, entry?.displayName]);
    if (match === undefined || (tool !== undefined && tool !== match)) return GENERIC_DIAGNOSTIC;
    tool = match;
  }
  if (tool === undefined || (latest !== undefined && latest.tool !== tool)) return GENERIC_DIAGNOSTIC;
  return { kind: 'known', tool, latestToolFailed: latest?.failed ?? false };
}

export function describeDeniedActionDiagnostic(diagnostic: DeniedActionDiagnostic): string | undefined {
  if (diagnostic.kind === 'generic') return undefined;
  return `agy blocked tool use: denied actions. Tool: ${TOOL_LABELS[diagnostic.tool]}.`
    + (diagnostic.latestToolFailed ? ' Latest tool step reported an error.' : '');
}
