import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isScopeRef, parseScopeRef } from '#faceted-prompting';
import { getResourcesDir } from '../../../infra/resources/index.js';
import type { WorkflowSource } from '../../../infra/config/loaders/workflowDiscovery.js';
import type { WorkflowTrustSource } from '../../../infra/config/loaders/workflowTrustSource.js';
import type { WorkflowReadPort, WorkflowReadPortDirEntry } from '../../../infra/config/loaders/workflowReadPort.js';
import type { ConfigApprovalTarget, WorkflowApprovalTarget } from './approval.js';
import {
  assertCleanPathInput,
  ConfinedReadError,
  inspectConfinedPath,
  isLogicalSubpath,
  listConfinedDirectory,
  matchAllowedRoot,
  readConfinedFile,
  resolveAnchorRoot,
  resolveManagedSubRoot,
  type AllowedRoot,
  type ConfinedReaderHooks,
} from './confinedReader.js';

const USER_MANAGED_RESOURCE_DIRS = [
  'workflows',
  'facets',
  'personas',
  'policies',
  'knowledge',
  'instructions',
  'output-contracts',
  'steps',
  'companions',
  'schemas',
  'provider-options',
  'facet-pools',
  'repertoire',
] as const;

export function isWorkflowPathIdentifier(identifier: string): boolean {
  return (
    identifier.startsWith('/')
    || identifier.startsWith('~')
    || identifier.startsWith('./')
    || identifier.startsWith('../')
    || identifier.endsWith('.yaml')
    || identifier.endsWith('.yml')
  );
}

function toPosixRelative(rootDir: string, targetPath: string): string {
  return relative(rootDir, targetPath).split(sep).join('/');
}

/**
 * Pre-validate a workflow identifier before any config snapshot or candidate FS I/O.
 * Performs Stage 0 + Stage 2 logical containment only.
 */
export function preValidateWorkflowIdentifier(
  identifier: string,
  target: WorkflowApprovalTarget,
): void {
  assertCleanPathInput(identifier);

  if (isScopeRef(identifier)) {
    const scopeRef = parseScopeRef(identifier);
    for (const part of [scopeRef.owner, scopeRef.repo, scopeRef.name]) {
      assertCleanPathInput(part);
      if (part === '.' || part === '..' || part.includes('..') || part.includes('\\')) {
        throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Invalid scope reference');
      }
    }
    return;
  }

  if (isWorkflowPathIdentifier(identifier)) {
    if (identifier.startsWith('~')) {
      throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Home directory expansion is not allowed in MCP workflow paths');
    }
    const projectRoot = resolveAnchorRoot(target.cwd, 'project');
    if (projectRoot === undefined) {
      throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Project root does not exist');
    }
    matchAllowedRoot(identifier, projectRoot.canonicalRoot, [projectRoot]);
    return;
  }

  // Named identifier (bare or category/name)
  const segments = identifier.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..' || segment.includes('\\')) {
      throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Invalid workflow name');
    }
  }
}

export interface ConfinedConfigScope {
  readonly projectAnchor: AllowedRoot;
  readonly globalConfigAnchor: AllowedRoot | undefined;
  readOptionalConfigFile(filePath: string): string | undefined;
}

export function createConfinedConfigScope(
  target: ConfigApprovalTarget,
  hooks?: ConfinedReaderHooks,
): ConfinedConfigScope {
  const projectAnchor = resolveAnchorRoot(target.cwd, 'project');
  if (projectAnchor === undefined) {
    throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Project root does not exist');
  }
  const allowedProjectAnchor = resolveAnchorRoot(target.allowedProjectRoot, 'project');
  if (allowedProjectAnchor === undefined) {
    throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Allowed project root does not exist');
  }
  matchAllowedRoot(projectAnchor.canonicalRoot, allowedProjectAnchor.canonicalRoot, [allowedProjectAnchor]);

  const globalConfigAnchor = resolveAnchorRoot(target.globalConfigDirectory, 'config');

  const readOptionalConfigFile = (filePath: string): string | undefined => {
    assertCleanPathInput(filePath);
    const resolved = resolve(filePath);
    const projectTaktPath = join(projectAnchor.canonicalRoot, '.takt');
    const relFromProjectTakt = relative(projectTaktPath, resolved);

    if (isLogicalSubpath(relFromProjectTakt) && relFromProjectTakt !== '') {
      const projectTaktRoot = resolveManagedSubRoot(projectAnchor, ['.takt'], 'config');
      if (projectTaktRoot === undefined) {
        return undefined;
      }
      try {
        return readConfinedFile(resolved, projectTaktRoot.canonicalRoot, [projectTaktRoot], hooks).content;
      } catch (error) {
        if (error instanceof ConfinedReadError && error.code === 'NOT_FOUND') {
          return undefined;
        }
        throw error;
      }
    }

    if (globalConfigAnchor !== undefined) {
      const relFromGlobal = relative(globalConfigAnchor.canonicalRoot, resolved);
      if (isLogicalSubpath(relFromGlobal) && relFromGlobal !== '') {
        try {
          return readConfinedFile(resolved, globalConfigAnchor.canonicalRoot, [globalConfigAnchor], hooks).content;
        } catch (error) {
          if (error instanceof ConfinedReadError && error.code === 'NOT_FOUND') {
            return undefined;
          }
          throw error;
        }
      }
    } else {
      const relFromGlobal = relative(resolve(target.globalConfigDirectory), resolved);
      if (isLogicalSubpath(relFromGlobal) && relFromGlobal !== '') {
        return undefined;
      }
    }

    throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Configuration file is outside the allowed config scope');
  };

  return {
    projectAnchor,
    globalConfigAnchor,
    readOptionalConfigFile,
  };
}

export interface ConfinedWorkflowScope {
  readonly projectAnchor: AllowedRoot;
  readonly globalConfigAnchor: AllowedRoot | undefined;
  readonly builtinAnchor: AllowedRoot | undefined;
  readonly port: WorkflowReadPort;
  formatPublicWorkflowPath(canonicalFilePath: string, source: WorkflowSource): string;
}

export function createConfinedWorkflowScope(
  target: WorkflowApprovalTarget,
  hooks?: ConfinedReaderHooks,
): ConfinedWorkflowScope {
  const configScope = createConfinedConfigScope(target, hooks);
  const { projectAnchor, globalConfigAnchor } = configScope;
  const builtinAnchor = resolveAnchorRoot(getResourcesDir(), 'builtin');

  const collectAllowedResourceRoots = (): AllowedRoot[] => {
    const roots: AllowedRoot[] = [projectAnchor];
    if (globalConfigAnchor !== undefined) {
      for (const sub of USER_MANAGED_RESOURCE_DIRS) {
        const subRoot = resolveManagedSubRoot(globalConfigAnchor, [sub], sub === 'repertoire' ? 'repertoire' : 'user', sub);
        if (subRoot !== undefined) {
          roots.push(subRoot);
        }
      }
    }
    if (builtinAnchor !== undefined) {
      roots.push(builtinAnchor);
    }
    return roots;
  };

  const isAbsentManagedUserPath = (candidatePath: string, baseDir: string): boolean => {
    assertCleanPathInput(candidatePath);
    const resolved = resolve(baseDir, candidatePath);
    const globalRoot = globalConfigAnchor?.canonicalRoot ?? resolve(target.globalConfigDirectory);
    const rel = relative(globalRoot, resolved);
    if (!isLogicalSubpath(rel) || rel === '') {
      return false;
    }
    const firstSegment = rel.split(sep)[0];
    if (firstSegment === undefined || !(USER_MANAGED_RESOURCE_DIRS as readonly string[]).includes(firstSegment)) {
      return false;
    }
    if (globalConfigAnchor === undefined) {
      return true;
    }
    const subRoot = resolveManagedSubRoot(
      globalConfigAnchor,
      [firstSegment],
      firstSegment === 'repertoire' ? 'repertoire' : 'user',
      firstSegment,
    );
    return subRoot === undefined;
  };

  const resolveParentWorkflowRoot = (
    parentSourcePath: string | undefined,
    parentSource: WorkflowTrustSource | undefined,
  ): AllowedRoot => {
    if (parentSource === 'user' && globalConfigAnchor !== undefined) {
      const userRoot = resolveManagedSubRoot(globalConfigAnchor, ['workflows'], 'user');
      if (userRoot !== undefined) return userRoot;
    }
    if (parentSource === 'builtin' && builtinAnchor !== undefined) {
      if (parentSourcePath !== undefined) {
        const rel = relative(builtinAnchor.canonicalRoot, resolve(parentSourcePath));
        const segments = rel.split(sep).filter((s) => s.length > 0);
        if (segments.length >= 2 && segments[1] === 'workflows') {
          const langRoot = resolveManagedSubRoot(builtinAnchor, [segments[0]!, 'workflows'], 'builtin');
          if (langRoot !== undefined) return langRoot;
        }
      }
      return builtinAnchor;
    }
    if (parentSource === 'repertoire' && globalConfigAnchor !== undefined && parentSourcePath !== undefined) {
      const repAnchor = resolveManagedSubRoot(globalConfigAnchor, ['repertoire'], 'repertoire');
      if (repAnchor !== undefined) {
        const rel = relative(repAnchor.canonicalRoot, resolve(parentSourcePath));
        const segments = rel.split(sep).filter((s) => s.length > 0);
        if (segments.length >= 3 && segments[0]!.startsWith('@') && segments[2] === 'workflows') {
          const pkgRoot = resolveManagedSubRoot(repAnchor, [segments[0]!, segments[1]!, 'workflows'], 'repertoire');
          if (pkgRoot !== undefined) return pkgRoot;
        }
      }
    }
    return projectAnchor;
  };

  const port: WorkflowReadPort = {
    readFile(filePath: string, baseDir?: string, options?: { readonly maxBytes?: number }) {
      const roots = collectAllowedResourceRoots();
      const result = readConfinedFile(filePath, baseDir ?? projectAnchor.canonicalRoot, roots, hooks, options);
      return { content: result.content, canonicalPath: result.canonicalPath };
    },

    fileExists(filePath: string, baseDir?: string): boolean {
      const effectiveBase = baseDir ?? projectAnchor.canonicalRoot;
      if (isAbsentManagedUserPath(filePath, effectiveBase)) {
        return false;
      }
      const roots = collectAllowedResourceRoots();
      const inspected = inspectConfinedPath(filePath, effectiveBase, roots);
      return inspected.exists && inspected.isFile === true;
    },

    assertRegularFileOrAbsent(filePath: string, baseDir?: string): boolean {
      const effectiveBase = baseDir ?? projectAnchor.canonicalRoot;
      if (isAbsentManagedUserPath(filePath, effectiveBase)) {
        return false;
      }
      const roots = collectAllowedResourceRoots();
      const inspected = inspectConfinedPath(filePath, effectiveBase, roots);
      if (!inspected.exists) {
        return false;
      }
      if (inspected.isFile !== true) {
        throw new ConfinedReadError('NOT_REGULAR_FILE', 'Target is not a regular file');
      }
      return true;
    },

    realpath(filePath: string, baseDir?: string): string {
      const roots = collectAllowedResourceRoots();
      const inspected = inspectConfinedPath(filePath, baseDir ?? projectAnchor.canonicalRoot, roots);
      if (!inspected.exists || inspected.canonicalPath === undefined) {
        throw new ConfinedReadError('NOT_FOUND', 'Target path not found');
      }
      return inspected.canonicalPath;
    },

    directoryExists(dirPath: string, baseDir?: string): boolean {
      const effectiveBase = baseDir ?? projectAnchor.canonicalRoot;
      if (isAbsentManagedUserPath(dirPath, effectiveBase)) {
        return false;
      }
      const roots = collectAllowedResourceRoots();
      const inspected = inspectConfinedPath(dirPath, effectiveBase, roots);
      return inspected.exists && inspected.isDirectory === true;
    },

    listDir(dirPath: string, baseDir?: string): readonly WorkflowReadPortDirEntry[] {
      const effectiveBase = baseDir ?? projectAnchor.canonicalRoot;
      if (isAbsentManagedUserPath(dirPath, effectiveBase)) {
        return [];
      }
      const roots = collectAllowedResourceRoots();
      return listConfinedDirectory(dirPath, effectiveBase, roots);
    },

    assertWorkflowCallPathAllowed(
      callIdentifier: string,
      parentSourcePath: string | undefined,
      parentSource: WorkflowTrustSource | undefined,
      basePath: string,
    ): string {
      assertCleanPathInput(callIdentifier);
      if (callIdentifier.startsWith('~') || isAbsolute(callIdentifier)) {
        throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Absolute or home-expanded workflow_call paths are not allowed');
      }
      const parentRoot = resolveParentWorkflowRoot(parentSourcePath, parentSource);
      const effectiveBase = parentSourcePath !== undefined ? dirname(parentSourcePath) : basePath;
      matchAllowedRoot(callIdentifier, effectiveBase, [parentRoot]);
      return resolve(effectiveBase, callIdentifier);
    },

    checkManagedWorkflowDir(dirPath: string, source: WorkflowTrustSource): boolean {
      assertCleanPathInput(dirPath);
      if (source === 'project') {
        const sub = resolveManagedSubRoot(projectAnchor, ['.takt', 'workflows'], 'project');
        return sub !== undefined;
      }
      if (source === 'user') {
        if (globalConfigAnchor === undefined) return false;
        const sub = resolveManagedSubRoot(globalConfigAnchor, ['workflows'], 'user');
        return sub !== undefined;
      }
      if (source === 'repertoire') {
        if (globalConfigAnchor === undefined) return false;
        const repRoot = resolveManagedSubRoot(globalConfigAnchor, ['repertoire'], 'repertoire');
        if (repRoot === undefined) return false;
        const rel = relative(repRoot.canonicalRoot, resolve(dirPath));
        if (!isLogicalSubpath(rel)) {
          throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Repertoire directory is outside allowed repertoire root');
        }
        const segments = rel.split(sep).filter((s) => s.length > 0);
        const sub = resolveManagedSubRoot(repRoot, segments, 'repertoire');
        return sub !== undefined;
      }
      if (source === 'builtin') {
        if (builtinAnchor === undefined) return false;
        const rel = relative(builtinAnchor.canonicalRoot, resolve(dirPath));
        if (!isLogicalSubpath(rel)) {
          throw new ConfinedReadError('PATH_NOT_ALLOWED', 'Builtin workflow directory is outside builtin resources');
        }
        const segments = rel.split(sep).filter((s) => s.length > 0);
        const sub = resolveManagedSubRoot(builtinAnchor, segments, 'builtin');
        return sub !== undefined;
      }
      return false;
    },

    readOptionalConfigFile(filePath: string): string | undefined {
      return configScope.readOptionalConfigFile(filePath);
    },
  };

  const formatPublicWorkflowPath = (canonicalFilePath: string, source: WorkflowSource): string => {
    if (source === 'project') {
      return canonicalFilePath;
    }
    if (source === 'user' && globalConfigAnchor !== undefined) {
      const userRoot = resolveManagedSubRoot(globalConfigAnchor, ['workflows'], 'user');
      if (userRoot !== undefined) {
        const rel = toPosixRelative(userRoot.canonicalRoot, canonicalFilePath);
        if (isLogicalSubpath(relative(userRoot.canonicalRoot, canonicalFilePath))) {
          return `user:${rel}`;
        }
      }
    }
    if (source === 'repertoire' && globalConfigAnchor !== undefined) {
      const repRoot = resolveManagedSubRoot(globalConfigAnchor, ['repertoire'], 'repertoire');
      if (repRoot !== undefined) {
        const rel = toPosixRelative(repRoot.canonicalRoot, canonicalFilePath);
        const parts = rel.split('/');
        if (parts.length >= 4 && parts[0]!.startsWith('@') && parts[2] === 'workflows') {
          return `repertoire:${parts[0]}/${parts[1]}/${parts.slice(3).join('/')}`;
        }
        return `repertoire:${rel}`;
      }
    }
    if (source === 'builtin' && builtinAnchor !== undefined) {
      const rel = toPosixRelative(builtinAnchor.canonicalRoot, canonicalFilePath);
      return `builtin:${rel}`;
    }
    return canonicalFilePath;
  };

  return {
    projectAnchor,
    globalConfigAnchor,
    builtinAnchor,
    port,
    formatPublicWorkflowPath,
  };
}
