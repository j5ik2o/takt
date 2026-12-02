import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { WorkflowStep } from '../../../core/models/index.js';
import { getResourcesDir } from '../../resources/index.js';
import {
  getGlobalSchemasDir,
  getProjectSchemasDir,
  isPathSafe,
} from '../paths.js';
import { getWorkflowReadPort } from './workflowReadPort.js';

const SAFE_SCHEMA_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function validateSchemaName(schemaName: string, field: string): string {
  if (!SAFE_SCHEMA_NAME_PATTERN.test(schemaName)) {
    throw new Error(`Invalid ${field} "${schemaName}": expected bare schema identifier`);
  }
  return schemaName;
}

interface StructuredOutputResolutionOptions {
  readonly projectDir: string;
  readonly resourceRoot?: string;
}

export function resolveStructuredOutput(
  step: { structured_output?: { schema_ref: string } },
  workflowSchemas: Record<string, string> | undefined,
  options: StructuredOutputResolutionOptions,
): WorkflowStep['structuredOutput'] {
  const schemaRef = step.structured_output?.schema_ref;
  if (!schemaRef) {
    return undefined;
  }

  const schemaName = validateSchemaName(workflowSchemas?.[schemaRef] ?? schemaRef, 'schema_ref');
  const candidateDirs = options.resourceRoot === undefined
    ? [
      getProjectSchemasDir(options.projectDir),
      getGlobalSchemasDir(),
      join(getResourcesDir(), 'schemas'),
    ]
    : [join(options.resourceRoot, 'schemas')];
  const readPort = getWorkflowReadPort();
  const schemaPath = candidateDirs
    .map((dir) => resolve(dir, `${schemaName}.json`))
    .find((candidate) => (readPort !== undefined ? readPort.fileExists(candidate) : existsSync(candidate)));

  if (!schemaPath) {
    throw new Error(`Structured output schema not found for ref "${schemaRef}"`);
  }

  if (readPort === undefined) {
    const isAllowed = candidateDirs
      .map((dir) => resolve(dir))
      .some((dir) => isPathSafe(dir, schemaPath));
    if (!isAllowed) {
      throw new Error(`Invalid schema path for ref "${schemaRef}"`);
    }
  }

  const schemaContent = readPort !== undefined
    ? readPort.readFile(schemaPath).content
    : readFileSync(schemaPath, 'utf-8');

  return {
    schemaRef,
    schema: JSON.parse(schemaContent) as Record<string, unknown>,
  };
}
