import { readFileSync, statSync } from 'node:fs';
import { getWorkflowReadPort } from './workflowReadPort.js';

export function readWorkflowFile(filePath: string): string {
  const readPort = getWorkflowReadPort();
  if (readPort !== undefined) {
    return readPort.readFile(filePath).content;
  }
  if (!statSync(filePath).isFile()) {
    throw new Error(`Workflow path must be a regular file: ${filePath}`);
  }
  return readFileSync(filePath, 'utf-8');
}
