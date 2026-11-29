import { fileURLToPath } from 'node:url';

export function ownBinDirectory(): string {
  return fileURLToPath(new URL('../../../bin', import.meta.url));
}

export function ownBinPathEntries(
  platform: NodeJS.Platform = process.platform,
  directory: string = ownBinDirectory(),
): string[] {
  if (platform === 'win32') return [];
  if (directory.includes(':')) return [];
  return [directory];
}

export function prependPathEntries(
  pathValue: string,
  entries: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  if (entries.length === 0) return pathValue;
  const sep = delimiterFor(platform);
  const deduped: string[] = [];
  for (const e of entries) if (!deduped.includes(e)) deduped.push(e);
  const rest = pathValue === '' ? [] : pathValue.split(sep).filter((s) => !deduped.includes(s));
  return [...deduped, ...rest].join(sep);
}

function delimiterFor(platform: NodeJS.Platform): string {
  return platform === 'win32' ? ';' : ':';
}

export function putOwnBinFirstOnProcessPath(
  env: NodeJS.ProcessEnv = process.env,
  entries: readonly string[] = ownBinPathEntries(),
): void {
  if (entries.length === 0) return;
  if (env.PATH === undefined || env.PATH === '') return;
  env.PATH = prependPathEntries(env.PATH, entries);
}
