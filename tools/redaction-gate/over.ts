// Over-redaction (design 8.4, a record, not a gate): how much of the text outside the secret each implementation
// leaves readable. The random corpus is rebuilt from the same seed for every implementation (design 2.4: the old
// over.ts kept drawing from one seed across implementations, so each read different inputs).
//   tsx over.ts [--candidate candidate]
import { lcg } from './inputs/rng.js';
import { loadImpl, type Impl } from './lib/impl.js';
import { hiddenMask, occurrences } from './lib/leak.js';

const S = ['Zq', '24', 'Zq'].join('');
const NL = '\n';

function corpus(kind: 'json' | 'echo' | 'daemon', seed = 0x5eed1234): string[] {
  const { pick: rnd } = lcg(seed);
  const pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)]!;
  const int = (a: number, b: number) => a + rnd(b - a + 1);
  const ordinary = (c: number): string[] => {
    const out: string[] = [];
    const plain = rnd(2) === 0;
    for (let k = 0; k < int(3, 8); k++) {
      if (kind === 'json' && !plain) out.push(`{"level":30,"time":${1732780800000 + c * 100 + k},"msg":"step ${c}-${k} done","ok":true,"tokens":${k * 7}}`);
      else if (kind === 'json') out.push(`step ${c}-${k}: compiled 12 files in 0.${k}s`);
      else if (kind === 'echo') out.push(` ✓ src/__tests__/case${c}-${k}.test.ts (3 tests) ${k * 11}ms`);
      else out.push(`response ${c}-${k}: status=200 elapsed=${k * 3}ms bytes=${k * 1024}`);
    }
    return out;
  };
  const secretLine = (c: number): string => {
    if (kind === 'json') {
      const key = pick(['token', 'password', 'secret', 'api_key', 'access_token']);
      const q = pick(["'", '"', '\\"']);
      return `{"level":30,"msg":"exec ${c}","cmd":"${pick(['', 'curl ', 'run: ', 'sh -c '])}deploy --${key}${pick(['=', ': '])}${q}${S}${q}"}`;
    }
    if (kind === 'echo') {
      return pick([`$ echo "token='${S}'"`, `$ echo password=${S} > .env`, `echo 'password: ' "${S}"`, `sh -c 'deploy --token="${S}"'`, `$ export API_KEY=${S}`]);
    }
    return pick([`request body {"cmd":"login password=\\"${S}\\""}`, `[daemon] env TOKEN=${S} PATH=/usr/bin`, `[daemon] project registered https://u:${S}@host/repo`, `[daemon] mysql -u root -p${S} -h db`]);
  };
  return Array.from({ length: 100 }, (_, c) => [secretLine(c), ...ordinary(c)].join(NL) + NL);
}

/** #231: ordinary uses of `-p` with no command that takes a password. Every line should stay as readable as before. */
export const DASH_P_LINES: readonly string[] = [
  'mkdir -p build/out', 'mkdir -p ~/.cache/x && cd ~/.cache/x', 'docker run -p 8080:80 nginx', 'docker run --rm -p 5432:5432 db',
  'ssh -p 22 user@host', 'ssh -p 2222 deploy@build', 'scp -P 22 -p a.txt host:/tmp', 'pytest -p no:cacheprovider', 'pytest -p xdist -n 4',
  'cp -p src.txt dst.txt', 'cp -rp dir1 dir2', 'rsync -p -r a/ b/', 'install -p -m 644 a b', 'tar -xpf a.tar', 'unzip -p a.zip x',
  'git add -p', 'git log -p -1', 'git stash -p', 'git checkout -p HEAD', 'git diff -p', 'patch -p1 < fix.diff', 'patch -p0 -i a.patch',
  'ps -p 1234 -o comm', 'kill -9 -p 42', 'nc -l -p 9000', 'nmap -p 80,443 host', 'ping -p ff host', 'python -p', 'perl -p -e s/a/b/ f',
  'sed -n -p f', 'grep -p x f', 'npm pack -p', 'node -p "1+1"', 'node -p process.version', 'jq -p . f.json', 'bash -p -c true',
  'xargs -p rm', 'read -p "name: " n', 'printf -p', 'make -p', 'lsof -p 99', 'strace -p 1', 'gdb -p 1', 'timeout -p 5 cmd',
  'ln -p a b', 'touch -p a', 'ls -p', 'find . -perm -p', 'chmod -p 644 a', 'stat -p a',
];

/** 3.5: an ordinary word after a value that holds `\`. Records how many words each implementation hides. */
export const BACKSLASH_LINES: readonly string[] = Array.from({ length: 50 }, (_, i) => {
  const word = ['next', 'done', '--verbose', 'build', 'ok'][i % 5]!;
  switch (i % 5) {
    case 0: return `--password=a\\b ${word} ${i}`;
    case 1: return `password=C:\\Users\\x${i} ${word}`;
    case 2: return `{"cmd":"login token=\\"a${i}\\" ${word}"}`;
    case 3: return `token: x\\y${i} ${word} more`;
    default: return `run --secret=q\\${i} ${word}`;
  }
});

const readable = (text: string, ranges: readonly { start: number; end: number }[], secret: string): number => {
  const hidden = hiddenMask(ranges, text.length);
  const inSecret = new Uint8Array(text.length);
  for (const { at } of occurrences(text, [secret])) inSecret.fill(1, at, at + secret.length);
  let total = 0, kept = 0;
  for (let i = 0; i < text.length; i++) if (!inSecret[i]) { total++; if (!hidden[i]) kept++; }
  return total === 0 ? 1 : kept / total;
};

function streamRanges(impl: Impl, writes: readonly string[]) {
  const s = impl.stream();
  const ranges: { start: number; end: number }[] = [];
  let offset = 0;
  const take = (c: { text: string; ranges: readonly { start: number; end: number }[] }) => {
    for (const r of c.ranges) ranges.push({ start: offset + r.start, end: offset + r.end });
    offset += c.text.length;
  };
  for (const w of writes) take(s.write(w, {}));
  take(s.flush({}));
  return ranges;
}

const hiddenWords = (impl: Impl, line: string) => {
  const hidden = hiddenMask(impl.ranges(line, new Set()), line.length);
  let words = 0;
  for (const m of line.matchAll(/\S+/g)) if ([...m[0]].some((_, k) => hidden[m.index! + k])) words++;
  return words;
};

const arg = (name: string, fallback: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1]! : fallback;
};
const impls = [await loadImpl('base'), await loadImpl(arg('candidate', 'candidate') as 'candidate')];
console.log('| corpus | impl | display readable | stream (per line) readable | display < 50% |\n|---|---|---:|---:|---:|');
for (const kind of ['json', 'echo', 'daemon'] as const) {
  for (const impl of impls) {
    const texts = corpus(kind);
    const disp = texts.map((t) => readable(t, impl.ranges(t, new Set()), S));
    const stream = texts.map((t) => readable(t, streamRanges(impl, t.split(/(?<=\n)/)), S));
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    console.log(`| ${kind} | ${impl.name} | ${(mean(disp) * 100).toFixed(1)}% | ${(mean(stream) * 100).toFixed(1)}% | ${disp.filter((x) => x < 0.5).length}/100 |`);
  }
}
console.log('\n| set | impl | lines | fully readable lines | hidden words |\n|---|---|---:|---:|---:|');
for (const [name, lines] of [['#231 -p (50)', DASH_P_LINES], ['3.5 backslash values (50)', BACKSLASH_LINES]] as const) {
  for (const impl of impls) {
    const full = lines.filter((l) => hiddenMask(impl.ranges(l, new Set()), l.length).every((h) => !h)).length;
    const words = lines.reduce((s, l) => s + hiddenWords(impl, l), 0);
    console.log(`| ${name} | ${impl.name} | ${lines.length} | ${full} | ${words} |`);
  }
}
