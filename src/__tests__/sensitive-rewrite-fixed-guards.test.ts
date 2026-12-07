/**
 * Forms of docs/design/redaction-rewrite.md 10.1 that the code before the rewrite already prints as
 * the rewrite must: they guard against losing them. Secrets are made-up words.
 */
import { describe, expect, it } from 'vitest';
import { createSensitiveTextStreamRedactor } from '../shared/utils/sensitive-stream.js';
import { sanitizeSensitiveText } from '../shared/utils/sensitive-text.js';

const NL = '\n';
const S = ['Zq', '24', 'Zq'].join('');
const L = ['Zq', '01', 'Zq'].join('');

function streamed(text: string): string {
  const redactor = createSensitiveTextStreamRedactor();
  return redactor.write(text, undefined) + redactor.flush(undefined);
}

// The display only: the stream before the rewrite hides the scheme word together with the token.
describe('the display keeps the scheme word of an authorization header readable', () => {
  it.each(['Bearer', 'Basic'])('%s', (scheme) => {
    expect(sanitizeSensitiveText(`Authorization: ${scheme} ${S}abcdefgh12`)).toBe(`Authorization: ${scheme} [REDACTED]`);
  });
});

describe('URL userinfo (#212, #218, #219)', () => {
  it.each([
    ['a scheme after `_`', `_https://u:@@${S}@host${NL}`],
    ['a scheme after a digit', `1https://u:@@${S}@host${NL}`],
    ['a password holding `@`', `https://u:${L}@${S}@host${NL}`],
    ['a password holding `@` and `;`', `https://u:${L}@a;${S}@host${NL}`],
  ])('hides %s', (_name, text) => {
    expect(sanitizeSensitiveText(text)).not.toContain(S);
    expect(streamed(text)).not.toContain(S);
  });

  it('without a host, the display and the stream give the same text', () => {
    const text = `https://u:@@${S}@${NL}`;
    expect(streamed(text)).toBe(sanitizeSensitiveText(text));
  });
});

describe('the stream hides a value repeated after or before its assignment (#214)', () => {
  it.each([
    `password=${S} echo ${S}`,
    `echo ${S} password=${S}`,
    `https://u:${S}@host echo ${S}`,
  ])('%s', (text) => {
    expect(streamed(text)).not.toContain(S);
  });
});
