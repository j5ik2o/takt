/**
 * The fixed strings the rewrite changes (docs/design/redaction-rewrite.md 10.1), and self-overlapping
 * execution secrets. They fail on the code before the rewrite. The forms of 10.1 that already pass
 * are in sensitive-rewrite-fixed-guards.test.ts. Secrets are made-up words.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { setExecutionSecrets } from '../shared/utils/execution-secrets.js';
import { createSensitiveTextStreamRedactor } from '../shared/utils/sensitive-stream.js';
import { sanitizeSensitiveText } from '../shared/utils/sensitive-text.js';

const NL = '\n';
const S = ['Zq', '24', 'Zq'].join('');

function streamed(writes: readonly string[]): string {
  const redactor = createSensitiveTextStreamRedactor();
  return writes.map((text) => redactor.write(text, undefined)).join('') + redactor.flush(undefined);
}

const display = (writes: readonly string[]): string => sanitizeSensitiveText(writes.join(''));

type Example = readonly [name: string, writes: readonly string[]];

/** The marker is shown by the display, the stream, or both. */
function describeHidden(row: string, examples: readonly Example[]): void {
  describe(row, () => {
    it.each(examples)('display hides %s', (_name, writes) => {
      expect(display(writes)).not.toContain(S);
    });
    it.each(examples)('stream hides %s', (_name, writes) => {
      expect(streamed(writes)).not.toContain(S);
    });
  });
}

describeHidden('an unclosed quote hides the following lines (#213)', [
  ['B-5', [`--password=''a'${NL}`, `${S}${NL}`]],
  ['B-6', [`password='a${NL}`, `${S}${NL}`]],
  ['B-7', [`password='a'"${NL}`, `${S}${NL}`]],
]);

// Without a line end: the flush of the stream takes the trailing `@` that the display keeps.
describe('URL userinfo without a host: the display and the stream give the same text (#212)', () => {
  it.each([`https://u:@@${S}@`, 'https://u:@pa55@'])('%s', (text) => {
    expect(streamed([text])).toBe(display([text]));
  });
});

describe('a value repeated elsewhere (#214)', () => {
  it.each<Example>([
    ['after the assignment', [`password=${S} echo ${S}`]],
    ['before the assignment', [`echo ${S} password=${S}`]],
    ['after a URL password', [`https://u:${S}@host echo ${S}`]],
  ])('display hides %s', (_name, writes) => {
    expect(display(writes)).not.toContain(S);
  });
});

describeHidden('`-p` after any command (#231)', [
  ['an unknown tool', [`tool -p ${S}${NL}`]],
  ['sshpass', [`sshpass -p ${S} ssh h${NL}`]],
  ['mysql with the value attached after another option', [`mysql -u root -p${S} -h db${NL}`]],
]);

describeHidden('the next word after a value holding `\\` (3.5, #194 D)', [
  ['an option value', [`--password=a\\b ${S}${NL}`]],
  ['across one line end', [`echo "token='a'vvv\\'${NL}`, ` ${S} end"${NL}`]],
  ['the rest of the value word', [`echo "token='a'vvv\\"${S}'${NL}`, `after${NL}`]],
  ['no next word: two line ends', [`echo "token='a'vvv\\"${S}'${NL}${NL}`]],
  ['no next word: the end of the text', [`echo "token='a'vvv\\"${S}'`]],
]);

describeHidden('J-6: a quote glued after a closed value and never closed again', [
  ['on the next line', [`{"cmd":"x password=\\"a\\""}${NL}`, `${S}${NL}`]],
]);

// The stream only: what a forced cut at 10,000 characters carries into the next write.
describe('what follows a forced cut stays hidden (5.5)', () => {
  const long = 'v'.repeat(10_050);
  it.each<Example>([
    ['(1) a cut right after an odd run of `\\`', [`password="${long}\\`, `${NL} ${S}"${NL}`]],
    ['(2) a cut while waiting for the next word', [`--password=${long}\\ `, ` ${S}${NL}`]],
    ['(3) a cut inside the next word', [`--password=${long}\\ x`, `" ${S}${NL}`]],
  ])('%s', (_name, writes) => {
    expect(streamed(writes)).not.toContain(S);
  });

  // Inside `\"` quotes (JSON in JSON): the cut falls after 1 to 3 backslashes.
  it.each([1, 2, 3].flatMap((before) => ['\\"', '\\\\"', '\\\\\\"'].map((after) => [before, after] as const)))(
    'inside `\\"` quotes: %i backslashes, then %s',
    (before, after) => {
      expect(streamed([`{"cmd":"login --token=\\"${long}${'\\'.repeat(before)}`, `${after} ${S}\\""}${NL}`])).not.toContain(S);
    },
  );
});

describe('a secret that overlaps itself (exec-overlap-chars)', () => {
  const secret = ['Qx9', 'Qx9', 'Qx'].join('');
  const text = `a ${secret}9Qx9Qx b${NL}`;
  afterEach(() => setExecutionSecrets([]));

  it.each<Example>([
    ['written one character at a time', [...text]],
    ['split inside the first occurrence', [text.slice(0, 7), text.slice(7)]],
    ['written at once', [text]],
  ])('the stream hides every occurrence, %s', (_name, writes) => {
    setExecutionSecrets([secret]);
    expect(streamed(writes)).toBe(`a [REDACTED] b${NL}`);
  });

  it('the display hides every occurrence', () => {
    setExecutionSecrets([secret]);
    expect(display([text])).toBe(`a [REDACTED] b${NL}`);
  });
});

describe('S-preview covers flush when e626 collects embedded values from pending (#13.previewCoversFlush)', () => {
  it.each<[string, string]>([
    ['nested quoted key value', `'token': Bearer x{"password":"{"password"`],
    ['partial glued word after escaped quote', `--password ""FAKE_PASS`],
    ['proxy-auth + bearer prefix derived via shadow collect (rnd-8697 shape)', ` FAKE_PREFIX-Proxy-Authorization: Basic token: Authorization: B`],
    ['chained auth headers derived via shadow collect (random-20261128#39757 shape)', ` Authorization: Bearer --password=Authorization: Bearer Authorization: B`],
  ])('preview hides at least what an immediate flush hides: %s', (_name, input) => {
    const live = createSensitiveTextStreamRedactor();
    const copy = createSensitiveTextStreamRedactor();
    live.write(input, undefined);
    copy.write(input, undefined);
    const preview = live.preview(undefined);
    const flushed = copy.flush(undefined);
    expect(preview).toBe(flushed);
  });
});
