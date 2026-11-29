/** The public shape of `src/shared/utils/own-bin-path.ts` (docs/design/daemon-child-path.md, M1). */
export interface OwnBinPathModule {
  ownBinPathEntries(platform?: NodeJS.Platform, directory?: string): readonly string[];
  prependPathEntries(pathValue: string, entries: readonly string[], platform?: NodeJS.Platform): string;
  putOwnBinFirstOnProcessPath(env?: NodeJS.ProcessEnv, entries?: readonly string[]): void;
}

// A specifier held in a variable keeps the red tests type-checkable while the module does not exist.
export function loadOwnBinPath(): Promise<OwnBinPathModule> {
  const specifier: string = '../../shared/utils/own-bin-path.js';
  return import(specifier) as Promise<OwnBinPathModule>;
}
