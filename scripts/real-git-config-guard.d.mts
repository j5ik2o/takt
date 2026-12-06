export interface RealGitIdentityWatch {
  /** Throws when the identity keys of the watched shared Git config changed since the watch began. */
  check(label: string): void;
}

export function watchRealGitIdentity(directory: string): RealGitIdentityWatch;
