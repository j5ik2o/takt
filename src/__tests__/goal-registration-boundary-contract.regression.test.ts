import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { conversationId } from '../infra/conversations/identity.js';
import { prepareGoalBranch } from '../infra/goals/git.js';
import { goalRecord } from './helpers/goal-fixtures.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const boundaryModuleSpecifier = '../infra/goals/registrationBoundary.js';

function readSource(relativePath: string): ts.SourceFile {
  const fullPath = join(repoRoot, relativePath);
  const text = readFileSync(fullPath, 'utf8');
  return ts.createSourceFile(fullPath, text, ts.ScriptTarget.Latest, true);
}

function listImports(sourceFile: ts.SourceFile): Array<{ specifier: string; names: string[] }> {
  const imports: Array<{ specifier: string; names: string[] }> = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const names: string[] = [];
    const bindings = statement.importClause?.namedBindings;
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        names.push(element.propertyName?.text ?? element.name.text);
      }
    }
    imports.push({ specifier: statement.moduleSpecifier.text, names });
  }
  return imports;
}

const legacyRegistrationFunctions = ['createGoal', 'registerReservedGoal', 'reverifyReservedGoal'];

function listProductionSources(directory: string): string[] {
  return readdirSync(join(repoRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    const relativePath = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : listProductionSources(relativePath);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [relativePath] : [];
  });
}

describe('Issue #289 goal registration boundary contract', () => {
  it('provides src/infra/goals/registrationBoundary.ts as the single prepare/commit boundary', async () => {
    const boundaryPath = join(repoRoot, 'src/infra/goals/registrationBoundary.ts');
    expect(existsSync(boundaryPath)).toBe(true);

    const boundaryModule = await import(boundaryModuleSpecifier) as Record<string, unknown>;
    expect(typeof boundaryModule.registerGoalAtBoundary).toBe('function');
    expect(typeof boundaryModule.prepareGoalRegistration).toBe('function');
    expect(typeof boundaryModule.commitGoalRegistration).toBe('function');
    expect(typeof boundaryModule.GoalRegistrationConflictError).toBe('function');
  });

  it('routes conversation approval (conversationService.ts) through registrationBoundary.ts without direct lifecycle lock or service registration imports', () => {
    const source = readSource('src/features/manager/conversationService.ts');
    const imports = listImports(source);

    const boundaryImport = imports.find((entry) => entry.specifier === '../../infra/goals/registrationBoundary.js');
    expect(boundaryImport?.names ?? []).toContain('registerGoalAtBoundary');

    const lifecycleLockImport = imports.find((entry) => entry.specifier === '../../infra/conversations/managerLifecycleLock.js');
    expect(lifecycleLockImport).toBeUndefined();

    const serviceImport = imports.find((entry) => entry.specifier === '../../infra/goals/service.js');
    expect(serviceImport?.names ?? []).not.toContain('registerReservedGoal');
    expect(serviceImport?.names ?? []).not.toContain('reverifyReservedGoal');
    expect(serviceImport?.names ?? []).not.toContain('createGoal');
  });

  it('routes MCP direct goal creation (goalOperations.ts) through registrationBoundary.ts without direct lifecycle lock or createGoal imports', () => {
    const source = readSource('src/features/mcp/goalOperations.ts');
    const imports = listImports(source);

    const boundaryImport = imports.find((entry) => entry.specifier === '../../infra/goals/registrationBoundary.js');
    expect(boundaryImport?.names ?? []).toContain('registerGoalAtBoundary');

    const lifecycleLockImport = imports.find((entry) => entry.specifier === '../../infra/conversations/managerLifecycleLock.js');
    expect(lifecycleLockImport).toBeUndefined();

    const serviceImport = imports.find((entry) => entry.specifier === '../../infra/goals/service.js');
    expect(serviceImport?.names ?? []).not.toContain('createGoal');
  });

  it('routes director registration (directorGoalRegistration.ts) through the prepare/commit boundary that keeps the caller-held lifecycle lock', () => {
    const imports = listImports(readSource('src/features/manager/directorGoalRegistration.ts'));

    const boundaryImport = imports.find((entry) => entry.specifier === '../../infra/goals/registrationBoundary.js');
    expect(boundaryImport?.names ?? []).toEqual(expect.arrayContaining(['prepareGoalRegistration', 'commitGoalRegistrationUnderLifecycleLock']));
    // The caller holds L_mgr(repo); commitGoalRegistration would take it again and wait on itself.
    expect(boundaryImport?.names ?? []).not.toContain('commitGoalRegistration');
    expect(boundaryImport?.names ?? []).not.toContain('registerGoalAtBoundary');
    for (const { specifier, names } of imports) {
      for (const name of legacyRegistrationFunctions) expect(names, specifier).not.toContain(name);
    }
  });

  it('does not publicly export createGoal, registerReservedGoal, or reverifyReservedGoal from src/infra/goals/service.ts', async () => {
    const serviceModule = await import('../infra/goals/service.js') as Record<string, unknown>;

    for (const name of legacyRegistrationFunctions) expect(serviceModule).not.toHaveProperty(name);
  });

  it('keeps the legacy registration functions out of every production import', () => {
    const offenders = listProductionSources('src')
      .filter((path) => path !== 'src/infra/goals/registrationService.ts')
      .flatMap((path) => listImports(readSource(path))
        .flatMap(({ names }) => names.filter((name) => legacyRegistrationFunctions.includes(name)).map((name) => `${path}: ${name}`)));

    expect(offenders).toEqual([]);
  });

  it('returns startRef, startCommit, integrationRef, and integrationCommit from prepareGoalBranch for commit-time ref freshness checks', async () => {
    const repo = join(realpathSync(getGlobalConfigDir()), 'contract-ref-repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'init'], {
      cwd: repo,
      stdio: 'pipe',
    });
    const head = execFileSync('git', ['rev-parse', '--verify', 'refs/heads/main^{commit}'], {
      cwd: repo,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();

    const prepared = await prepareGoalBranch(repo, goalRecord().id, 'main', 'main');
    expect(prepared).toMatchObject({
      startBranch: 'main',
      startRef: 'refs/heads/main',
      startCommit: head,
      integrationBranch: 'main',
      integrationRef: 'refs/heads/main',
      integrationCommit: head,
    });
  });

  it('rejects commitGoalRegistration when approval revision becomes stale via assertReservationCurrent', async () => {
    const boundaryPath = join(repoRoot, 'src/infra/goals/registrationBoundary.ts');
    expect(existsSync(boundaryPath)).toBe(true);

    const boundaryModule = await import(boundaryModuleSpecifier) as {
      prepareGoalRegistration: (mode: 'reserved', input: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
      commitGoalRegistration: (prepared: unknown, context: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
      GoalRegistrationConflictError: new (reason: string, message?: string) => Error & { reason: string };
    };

    const repoRaw = join(realpathSync(getGlobalConfigDir()), 'contract-stale-rev-repo');
    mkdirSync(repoRaw, { recursive: true });
    const repo = realpathSync(repoRaw);
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'init'], {
      cwd: repo,
      stdio: 'pipe',
    });
    const signal = new AbortController().signal;
    const prepared = await boundaryModule.prepareGoalRegistration(
      'reserved',
      {
        cwd: repo,
        id: goalRecord().id,
        creationOrigin: 'manager',
        objective: 'Test objective',
        outOfScope: ['None'],
        acceptanceCriteria: ['Done'],
        constraints: ['None'],
        startBranch: 'main',
        integrationBranch: 'main',
      },
      signal,
    );

    await expect(
      boundaryModule.commitGoalRegistration(
        prepared,
        {
          kind: 'conversation_manager',
          configDirectory: realpathSync(getGlobalConfigDir()),
          expectedManagerId: conversationId({ kind: 'repository', repositoryDirectory: repo }),
          expectedApprovalRevision: 1,
          assertReservationCurrent: () => {
            throw new boundaryModule.GoalRegistrationConflictError('stale_approval_revision', 'Approval revision changed');
          },
        },
        signal,
      ),
    ).rejects.toMatchObject({ reason: 'stale_approval_revision' });
  });
});
