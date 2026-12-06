// Variables that point git at another repository or override who a commit belongs to.
// Inherited from the shell that started the tests, they would send a throwaway-repo
// command to a real checkout, or replace the identity a fixture commits with.
const REPOSITORY_AND_IDENTITY_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
];

/** The current environment, keeping the shared setup's isolated Git config, for git run in a throwaway repository. */
export function throwawayGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of REPOSITORY_AND_IDENTITY_KEYS) delete env[key];
  return env;
}
