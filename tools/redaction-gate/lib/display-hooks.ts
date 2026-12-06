// The redaction entry points the copied ToolActivityDisplay calls (prepare.ts routes its `sensitiveText.ts` here).
// The rig sets the context before each run.
export interface DisplayRedactor {
  readonly sensitiveValues: unknown;
  write(text: string, source: unknown, substringValues?: readonly string[]): string;
  flush(source: unknown, substringValues?: readonly string[]): string;
  preview(source: unknown): string;
}

export interface DisplayContext {
  display(text: string): string;
  known(text: string, source: unknown): string;
  redactor(): DisplayRedactor;
}

let current: DisplayContext | undefined;

export function setDisplayContext(context: DisplayContext | undefined): void {
  current = context;
}

export function displayHooks(): DisplayContext {
  if (current === undefined) throw new Error('the display ran outside a redaction-gate context');
  return current;
}
