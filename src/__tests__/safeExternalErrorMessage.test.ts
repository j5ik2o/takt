import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { z as z4 } from 'zod/v4';
import { safeExternalErrorMessage } from '../shared/utils/safeExternalErrorMessage.js';

const marker = ['Zq24Zq', 'fake', 'fake'].join('-');

describe('safeExternalErrorMessage', () => {
  it('preserves the stable external error categories', () => {
    expect(safeExternalErrorMessage(new Error('EACCES: /Users/jane/report.md'))).toBe(
      'permission denied',
    );
    expect(safeExternalErrorMessage(new Error('ENOENT: /Users/jane/report.md'))).toBe(
      'not found',
    );
  });

  it('composes sensitive text redaction with path masking', () => {
    expect(safeExternalErrorMessage(new Error(
      'api_key=plain-secret Evidence: /Users/jane/report.md',
    ))).toBe('api_key=[REDACTED] Evidence: [path]');
  });

  it('masks representative absolute paths in external errors', () => {
    expect(safeExternalErrorMessage(new Error('POSIX: /Users/jane/report.md'))).toBe(
      'POSIX: [path]',
    );
    expect(safeExternalErrorMessage(new Error('Windows: C:/Users/jane/report.md'))).toBe(
      'Windows: [path]',
    );
    expect(safeExternalErrorMessage(new Error('Home: ~/repo/report.md'))).toBe(
      'Home: [path]',
    );
  });

  it('hides JSON.parse SyntaxError fragments', () => {
    let parseError: unknown;
    try {
      JSON.parse(`${marker} broken`);
    } catch (error) {
      parseError = error;
    }
    const result = safeExternalErrorMessage(parseError);
    expect(result).toBe('invalid JSON');
    expect(result).not.toContain(marker);
    expect(result).not.toContain('Zq24Zq');
  });

  it.each([
    () => {
      try {
        JSON.parse(`${marker} broken`);
      } catch (error) {
        return new Error(error instanceof Error ? error.message : String(error));
      }
      throw new Error('expected parse failure');
    },
    () => new Error("Expected property name or '}' in JSON at position 1"),
    () => new Error('Unterminated string in JSON at position 5'),
    () => new Error('Unexpected end of JSON input'),
  ])('normalizes wrapped JSON syntax errors without leaking fragments', (createError) => {
    const result = safeExternalErrorMessage(createError());
    expect(result).toBe('invalid JSON');
    expect(result).not.toContain(marker);
    expect(result).not.toContain('Zq24Zq');
  });

  it('normalizes ZodError from both zod and zod/v4 without leaking input details', () => {
    const schemaV3 = z.object({ id: z.uuid(), name: z.string().min(1) });
    const schemaV4 = z4.object({ kind: z4.literal('workspace'), name: z4.string().min(1) });
    for (const run of [
      () => schemaV3.parse({ id: marker, name: '' }),
      () => schemaV4.parse({ kind: marker, name: '' }),
    ]) {
      let validationError: unknown;
      try {
        run();
      } catch (error) {
        validationError = error;
      }
      const result = safeExternalErrorMessage(validationError);
      expect(result).toBe('invalid data format');
      expect(result).not.toContain(marker);
      expect(result).not.toContain('Zq24Zq');
    }
  });
});
