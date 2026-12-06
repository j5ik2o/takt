const NL = '\n';
const chunks = (text: string, n: number) => Array.from({ length: Math.ceil(text.length / n) }, (_, i) => text.slice(i * n, (i + 1) * n));

const PEM_HEAD = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
const PEM_TAIL = ['-----END', 'PRIVATE KEY-----'].join(' ');
/** A made-up PEM block of `length` characters: the body is `fake` repeated, in 64-character lines. */
export function fakePem(length: number): string {
  const inner = length - PEM_HEAD.length - PEM_TAIL.length - 2;
  const body = 'fake'.repeat(Math.ceil(inner / 4)).slice(0, inner);
  const lines = chunks(body, 65).map((l) => l.slice(0, 64)).join(NL).slice(0, inner);
  return `${PEM_HEAD}${NL}${lines.padEnd(inner, 'f')}${NL}${PEM_TAIL}`.slice(0, length);
}
