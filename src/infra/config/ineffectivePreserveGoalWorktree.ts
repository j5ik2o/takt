const warnedConfigPaths = new Set<string>();

export function warnIneffectivePreserveGoalWorktree(configPath: string, scope: 'project' | 'global', value: boolean | undefined): void {
  if (value !== false || warnedConfigPaths.has(configPath)) return;
  warnedConfigPaths.add(configPath);
  const source = scope === 'project' ? 'the project .takt/config.yaml' : 'the global config file';
  process.emitWarning(`TAKT ignores manager.preserve_goal_worktree: false in ${source} and keeps goal task work clones after integration. Check the contents before deleting a clone manually. A safe deletion command is planned in #279.`,
    { code: 'TAKT_INEFFECTIVE_CONFIG' });
}
