import { z as zodV3 } from 'zod';
import { z as zodV4 } from 'zod/v4';
import { YamlDiagnosticError } from '../../../shared/utils/yaml.js';
import { ConfinedReadError } from './confinedReader.js';

export type PublicDiagnosticCode =
  | 'WORKFLOW_PATH_NOT_ALLOWED'
  | 'WORKFLOW_NOT_FOUND'
  | 'WORKFLOW_NOT_REGULAR_FILE'
  | 'WORKFLOW_YAML_INVALID'
  | 'WORKFLOW_SCHEMA_INVALID'
  | 'RUNTIME_CONFIG_INVALID'
  | 'CONFIG_PATH_NOT_ALLOWED'
  | 'APPROVAL_INVALID';

export class PublicDiagnosticError extends Error {
  readonly code: PublicDiagnosticCode;

  constructor(code: PublicDiagnosticCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'PublicDiagnosticError';
    this.code = code;
  }
}

export function isPublicDiagnosticError(error: unknown): error is PublicDiagnosticError {
  return error instanceof PublicDiagnosticError;
}

export function workflowPathNotAllowedError(): PublicDiagnosticError {
  return new PublicDiagnosticError(
    'WORKFLOW_PATH_NOT_ALLOWED',
    'Workflow path is outside the allowed read scope',
  );
}

export function workflowNotFoundError(): PublicDiagnosticError {
  return new PublicDiagnosticError('WORKFLOW_NOT_FOUND', 'Workflow not found');
}

export function workflowNotRegularFileError(): PublicDiagnosticError {
  return new PublicDiagnosticError(
    'WORKFLOW_NOT_REGULAR_FILE',
    'Workflow target is not a regular file',
  );
}

export function configPathNotAllowedError(): PublicDiagnosticError {
  return new PublicDiagnosticError(
    'CONFIG_PATH_NOT_ALLOWED',
    'Configuration path is outside the allowed read scope',
  );
}

export function runtimeConfigInvalidError(yamlError?: YamlDiagnosticError): PublicDiagnosticError {
  if (yamlError !== undefined) {
    const { code, position, summary } = yamlError.diagnostic;
    const location = position !== undefined
      ? ` at line ${position.line}, column ${position.column}`
      : '';
    return new PublicDiagnosticError(
      'RUNTIME_CONFIG_INVALID',
      `Invalid runtime configuration YAML (${code}${location}: ${summary})`,
    );
  }
  return new PublicDiagnosticError(
    'RUNTIME_CONFIG_INVALID',
    'Runtime configuration failed validation',
  );
}

export function approvalInvalidError(): PublicDiagnosticError {
  return new PublicDiagnosticError('APPROVAL_INVALID', 'Approval verification failed');
}

function findCause<T>(error: unknown, predicate: (value: unknown) => value is T, maxDepth = 6): T | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < maxDepth && current !== undefined; depth += 1) {
    if (predicate(current)) {
      return current;
    }
    if (current instanceof Error && 'cause' in current) {
      current = current.cause;
    } else {
      break;
    }
  }
  return undefined;
}

function isZodError(error: unknown): error is Error {
  return error instanceof zodV3.ZodError
    || error instanceof zodV4.ZodError
    || (error instanceof Error && error.name === 'ZodError');
}

function isYamlDiagnostic(error: unknown): error is YamlDiagnosticError {
  return error instanceof YamlDiagnosticError;
}

function isConfinedReadError(error: unknown): error is ConfinedReadError {
  return error instanceof ConfinedReadError;
}

export function hasConfinedReadErrorCause(error: unknown): boolean {
  return findCause(error, isConfinedReadError) !== undefined;
}

function isApprovalFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.startsWith('Approval ');
}

function formatYamlWorkflowDiagnostic(yamlError: YamlDiagnosticError): PublicDiagnosticError {
  const { code, position, summary } = yamlError.diagnostic;
  const location = position !== undefined
    ? ` at line ${position.line}, column ${position.column}`
    : '';
  return new PublicDiagnosticError(
    'WORKFLOW_YAML_INVALID',
    `Invalid workflow YAML (${code}${location}: ${summary})`,
  );
}

export function toPublicWorkflowError(error: unknown): PublicDiagnosticError {
  if (isPublicDiagnosticError(error)) {
    return error;
  }

  const publicCause = findCause(error, isPublicDiagnosticError);
  if (publicCause !== undefined) {
    return publicCause;
  }

  if (isApprovalFailure(error)) {
    return approvalInvalidError();
  }

  const confined = findCause(error, isConfinedReadError);
  if (confined !== undefined) {
    if (confined.code === 'PATH_NOT_ALLOWED') return workflowPathNotAllowedError();
    if (confined.code === 'NOT_FOUND') return workflowNotFoundError();
    if (confined.code === 'FILE_TOO_LARGE') {
      return new PublicDiagnosticError(
        'WORKFLOW_SCHEMA_INVALID',
        'Workflow definition failed schema validation',
      );
    }
    return workflowNotRegularFileError();
  }

  const yamlError = findCause(error, isYamlDiagnostic);
  if (yamlError !== undefined) {
    return formatYamlWorkflowDiagnostic(yamlError);
  }

  const zodError = findCause(error, isZodError);
  if (zodError !== undefined) {
    return new PublicDiagnosticError(
      'WORKFLOW_SCHEMA_INVALID',
      'Workflow definition failed schema validation',
    );
  }

  if (error instanceof SyntaxError) {
    return new PublicDiagnosticError(
      'WORKFLOW_SCHEMA_INVALID',
      'Workflow definition failed schema validation',
    );
  }

  if (error instanceof Error) {
    const msg = error.message;
    if (
      msg.includes('must stay inside')
      || msg.includes('must not use symlinks')
      || msg.includes('must not be a symlink')
      || msg.includes('outside the allowed')
      || msg.includes('outside the builtin')
      || msg.includes('outside the project')
      || msg.includes('outside the repertoire')
      || msg.includes('cannot call invalid workflow identifier')
    ) {
      return workflowPathNotAllowedError();
    }
    if (msg.includes('Workflow not found') || msg.includes('Workflow file not found') || msg.includes('Workflow call not found')) {
      return workflowNotFoundError();
    }
    if (msg.includes('must be a regular file')) {
      return workflowNotRegularFileError();
    }
  }

  return new PublicDiagnosticError(
    'WORKFLOW_SCHEMA_INVALID',
    'Workflow definition failed schema validation',
  );
}

export function toPublicConfigError(error: unknown): PublicDiagnosticError {
  if (isPublicDiagnosticError(error)) {
    return error;
  }
  const publicCause = findCause(error, isPublicDiagnosticError);
  if (publicCause !== undefined) {
    return publicCause;
  }
  if (isApprovalFailure(error)) {
    return approvalInvalidError();
  }
  const confined = findCause(error, isConfinedReadError);
  if (confined !== undefined) {
    return configPathNotAllowedError();
  }
  const yamlError = findCause(error, isYamlDiagnostic);
  if (yamlError !== undefined) {
    return runtimeConfigInvalidError(yamlError);
  }
  return runtimeConfigInvalidError();
}

export function toPublicRuntimeError(error: unknown): PublicDiagnosticError {
  return toPublicConfigError(error);
}
