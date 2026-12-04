import { getErrorMessage } from './error.js';
import { sanitizeSensitiveText } from './sensitiveText.js';
import { sanitizePathText } from './pathText.js';

const JSON_SYNTAX_ERROR_PATTERN = /\bis not valid JSON\b|^Unexpected (?:token|end of JSON input|non-whitespace character after JSON)|(?:Expected property name[^\n]*|Unterminated string) in JSON\b/i;

function isZodError(error: unknown): boolean {
  return error instanceof Error
    && error.name === 'ZodError'
    && 'issues' in error
    && Array.isArray((error as { issues?: unknown }).issues);
}

export function safeExternalErrorMessage(error: unknown): string {
  // Always collapse SyntaxError (including JSON.parse input excerpts) to a fixed message on the safe side.
  if (error instanceof SyntaxError) {
    return 'invalid JSON';
  }
  if (isZodError(error)) {
    return 'invalid data format';
  }
  const message = sanitizeSensitiveText(getErrorMessage(error));
  if (/EACCES|EPERM|permission denied/i.test(message)) {
    return 'permission denied';
  }
  if (/ENOENT|no such file or directory/i.test(message)) {
    return 'not found';
  }
  if (JSON_SYNTAX_ERROR_PATTERN.test(message)) {
    return 'invalid JSON';
  }
  return sanitizePathText(message);
}
