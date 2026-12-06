export class RealUserHomeAccessError extends Error {}
export function assertIsolatedUserDirectories(env?: NodeJS.ProcessEnv): void;
export function detectRealUserTaktDirectories(initialHome: string | undefined): string[];
export function installRealUserHomeFsGuard(): void;
export function isWithinOrEqual(root: string, candidate: string): boolean;
export function protectDirectory(directory: string): void;
export function resolveThroughExistingPrefix(path: string, hops?: number): string;
export function touchesProtectedDirectory(path: string, directories?: Iterable<string>): boolean;
export function unprotectDirectory(directory: string): void;
