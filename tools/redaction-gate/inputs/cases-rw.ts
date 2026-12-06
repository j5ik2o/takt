// Inputs for the base-vs-candidate comparison. Secrets are assembled at run time.
import { lcg } from './rng.js';
const join = (...parts: string[]) => parts.join('');
export const S = join('Zq', '24', 'Zq');
const L = join('Zq', '01', 'Zq');
const T = join('Zq', '31', 'Zq');
const U = join('Zq', '41', 'Zq');
const V = join('Zq', '51', 'Zq');
export const MARKERS = [S, L, T, U, V];
// Assembled at run time so the source never holds an access-key-shaped literal.
const AKIA_SHAPE = join('AK', 'IA', 'ZQ24ZQ', 'ABCDEFGHIJ');
export const fake = (n: number): string => 'fake'.repeat(Math.ceil(n / 4)).slice(0, n);
const q = (n: number): string => 'q'.repeat(n);
const NL = '\n', LS = ' ';
export type Case = { id: string; writes: string[]; secrets: string[] };
const one = (id: string, text: string, secrets: string[]): Case => ({ id, writes: [text], secrets });

// ---- #2103 families (probe.ts of 2103-tip-vs-main, unchanged) ----
type C0 = { id: string; text: string; secrets: string[] };
type Case0 = C0;
const printable = Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i));

// Family A: read2 (304) and remeasure (380) construction.
export function familyRead2(): Case0[] {
  const cases: Case0[] = [];
  const chars = ['', ...printable];
  const shapes = [
    (c: string) => `curl https://u:${L}@host${c}TOKEN=left@${T}`,
    (c: string) => `https://u:${L}@host${c}TOKEN=left@${T}`,
    (c: string) => `run: https://u:${L}@host${c}TOKEN=left@${T}.`,
    (c: string) => `'https://u:${L}@host${c}TOKEN=left@${T}'`,
  ];
  let n = 0;
  for (const shape of shapes) {
    for (const c of chars) {
      cases.push({ id: `read2-${n++}`, text: shape(c), secrets: [T] });
    }
  }
  return cases;
}

// Family B: read3 key family (720 = 4 at-runs x 8 shapes x 15 keys x 2 separators;
// we add at-run 1..4 to include the single at sign the committed regex accepts).
const keys = [
  'token', 'secret', 'password', 'credentials', 'access_key', 'access-key', 'access_token',
  'refresh_token', 'private_key', 'api_key', 'api-key', 'TOKEN', 'session_id', 'cookie', 'authorization',
];

export function familyKeys(): Case0[] {
  const cases: Case0[] = [];
  const seps = [':', '='];
  const atRuns = [1, 2, 3, 4];
  const shapes: Array<(run: string, key: string, sep: string) => { text: string; secrets: string[] }> = [
    (run, key, sep) => ({ text: `https://u:${run}${key}${sep}${S}@host`, secrets: [S] }),
    (run, key, sep) => ({ text: `https://u:${run}${key}${sep}${S}@host;TOKEN=left@${T}`, secrets: [S, T] }),
    (run, key, sep) => ({ text: `curl https://u:${run}${key}${sep}${S}@host`, secrets: [S] }),
    (run, key, sep) => ({ text: `https://u:${run}${key}${sep}${S}@`, secrets: [S] }),
    (run, key, sep) => ({ text: `https://u:${run}${key}${sep}${S}@host/path`, secrets: [S] }),
    (run, key, sep) => ({ text: `https://u:${run}${key}${sep}${S}@host@evil.test`, secrets: [S] }),
    (run, key, sep) => ({ text: `https://u:${run}${key}${sep}${L}@${S}@host`, secrets: [S] }),
    (run, key, sep) => ({ text: `https://u:${run}${key}${sep}${S}@host,TOKEN=left@${T}`, secrets: [S, T] }),
    // read3's exact shape: the key assignment's value itself starts with '@'.
    (run, key, sep) => ({ text: `https://u:${run}${key}${sep}@${S}@host`, secrets: [S] }),
    (run, key, sep) => ({ text: `https://u:${run}${key}${sep}@${S}@host;TOKEN=left@${T}`, secrets: [S, T] }),
  ];
  for (const atRun of atRuns) {
    const run = '@'.repeat(atRun);
    for (const key of keys) {
      for (const sep of seps) {
        shapes.forEach((shape, shapeIndex) => {
          const made = shape(run, key, sep);
          cases.push({ id: `keys-a${atRun}-s${shapeIndex}-${key}-${sep}`, text: made.text, secrets: made.secrets });
        });
      }
    }
  }
  return cases;
}

// Family C: upstream #2103 T1-T5, T7, W5 inputs and variants.
export function familyTests(): Case0[] {
  const cases: Case0[] = [];
  const delims = [';', ',', '&', '|', "'", '"', '=', ')', ']', '}', '>', ':', ' ', '', '\t'];
  const prefixes = ['curl ', '', 'run: ', "'"];
  const suffixes = ['', ';TOKEN=left@' + T, ',TOKEN=left@' + T, '.', "'"];
  let n = 0;
  const add = (text: string, secrets: string[]) => cases.push({ id: `tests-${n++}`, text, secrets });
  // T1-T4 base shapes, with the at sign as password start and variants.
  for (const atRun of ['@', '@@', '@@@']) {
    for (const d of delims) {
      for (const pre of prefixes) {
        for (const suf of suffixes) {
          add(`${pre}https://u:${atRun}${S}@host${d}TOKEN=left@${T}${suf}`, [S, T]);
        }
      }
    }
  }
  // T5 shape and variants (password contains ; then a sensitive assignment).
  for (const user of ['alice', '', 'u']) {
    for (const atRun of ['@', '@@']) {
      for (const key of ['token', 'TOKEN', 'secret']) {
        add(`https://${user}:${atRun}${L};${key}=${T}@host`, [L, T]);
        add(`https://${user}:${atRun}${key}:${S}@host`, [S]);
        add(`https://${user}:${atRun}${S};${key}=left@${T}@host`, [S, T]);
      }
    }
  }
  // T7 exact and variants.
  add(`curl https://u:p@host;TOKEN=left@${T}`, [T]);
  add(`curl https://u:p@host;token=left@${T}`, [T]);
  // W5 exact and variants.
  add(`https://u:${S}@host;TOKEN=left@${T};https://u:${U}@host;TOKEN=left@${V}`, [S, T, U, V]);
  for (const d of [';', ',', '&']) {
    add(`https://u:${S}@host${d}TOKEN=left@${T}${d}https://u:${U}@host${d}TOKEN=left@${V}`, [S, T, U, V]);
  }
  return cases;
}

// Family D: matrix 2,853-like construction + broad lottery 30,000.
export function familyMatrix(): Case0[] {
  const cases: Case0[] = [];
  const schemes = ['https://', 'HTTPS://', 'redis://', 'a://', 'git+https://'];
  const users = ['u', 'alice', ''];
  const passwords = ['@', '@@', '@@@', '@@@@', `${S}`, `@${S}`, `${L}`, `@${L}`];
  const keys = ['token', 'TOKEN', 'secret', 'password', 'authorization'];
  const seps = [':', '='];
  const hosts = ['host', 'host:8080', '[2001:db8::1]:8080', 'host@evil.test'];
  const suffixes = ['', `=TOKEN=left@${T}`, `)TOKEN=left@${T}`, `]TOKEN=left@${T}`, `}TOKEN=left@${T}`, `>TOKEN=left@${T}`, `:TOKEN=left@${T}`, ` TOKEN=left@${T}`];
  let n = 0;
  for (const scheme of schemes) {
    for (const user of users) {
      for (const pw of passwords) {
        for (const key of keys) {
          for (const sep of seps) {
            for (const host of hosts) {
              for (const suffix of suffixes) {
                if (n >= 2853) break;
                cases.push({ id: `matrix-${n++}`, text: `${scheme}${user}:${pw}${key}${sep}${S}@${host}${suffix}`, secrets: [S] });
              }
            }
          }
        }
      }
    }
  }
  return cases;
}

export function familyLottery(count: number, seed0 = 0x2103): Case0[] {
  const rand = lcg(seed0).pick;
  const pick = <X>(xs: readonly X[]): X => xs[rand(xs.length)]!;
  const prefixes = ['', 'curl ', 'run: ', 'Authorization: Bearer ', "'", 'echo '];
  const schemes = ['https://', 'HTTPS://', 'redis://', 'a://', 'git+https://'];
  const users = ['u', 'alice', '', 'user', 'U'];
  const atRuns = ['', '@', '@@', '@@@', '@@@@'];
  const keys = ['', 'token', 'TOKEN', 'secret', 'password', 'credentials', 'access_key', 'access-key', 'access_token', 'refresh_token', 'private_key', 'api_key', 'api-key', 'session_id', 'cookie', 'authorization'];
  const seps = [':', '=', ';', ',', '&', '|', ' '];
  const secrets = [S, L, T, U, V];
  const hosts = ['host', 'host:8080', '[2001:db8::1]', 'host@evil.test', ''];
  const tails = ['', '/path', '?token=' + T, ';TOKEN=left@' + T, ',TOKEN=left@' + T, ')TOKEN=left@' + T, ' TOKEN=left@' + T, `@${T}`, `@${T}@host`];
  const cases: Case0[] = [];
  for (let i = 0; i < count; i++) {
    const secret = pick(secrets);
    const text = `${pick(prefixes)}${pick(schemes)}${pick(users)}:${pick(atRuns)}${pick(keys)}${pick(seps)}${secret}@${pick(hosts)}${pick(tails)}`;
    const declared = [secret];
    if (text.includes(T) && secret !== T) declared.push(T);
    if (text.includes(U) && secret !== U) declared.push(U);
    cases.push({ id: `lottery-${i}`, text, secrets: declared });
  }
  return cases;
}


export function families2103(): Case[] {
  const all = [...familyRead2(), ...familyKeys(), ...familyTests(), ...familyMatrix(), ...familyLottery(30000)];
  return all.map((c) => ({ id: c.id, writes: [c.text], secrets: c.secrets }));
}

// ---- #213 v2 reader cases and cases.mts (writes) ----
const markerOf = (text: string): string[] => MARKERS.filter((m) => text.includes(m));
const readerCases: { id: string; text: string; note: string }[] = [
  // ---- #213: open quotes ----
  { id: 'o1-single', text: `--password='a${NL}${S}${NL}`, note: 'single quote never closes' },
  { id: 'o1-double', text: `password="a${NL}${S}${NL}`, note: 'double quote never closes' },
  { id: 'o1-colon', text: `password: 'a${NL}${S}${NL}`, note: 'colon separator, single quote' },
  { id: 'o1-escaped', text: `--password='a\\'${NL}${S}${NL}`, note: 'escaped quote inside, never closes' },
  { id: 'o1-backslash-eol', text: `--password='a\\${NL}${S}${NL}`, note: 'line ends with a backslash' },
  { id: 'o1-json', text: `{"body":"{\\"password\\":\\"a${NL}${S}${NL}`, note: 'JSON escaped quotes, never closes' },
  { id: 'o1-json-token', text: `token=\\"a${NL}${S}${NL}`, note: 'escaped quote right after the separator' },
  { id: 'o1-far', text: `--password='a${NL}${q(10020)}${NL}${S}${NL}`, note: 'closing quote never comes, >10,000 chars' },
  { id: 'a4', text: `--password='a'"b${NL}${S}"${NL}`, note: '#194 A-4 glued quote on the next line' },
  { id: 'a5', text: `--password='a'"${NL}${S}${NL}"${NL}`, note: '#194 A-5 glued empty quote on the next line' },
  { id: 'a6', text: `--password='a'"b\\${NL}${S}"${NL}`, note: '#194 A-7 line ends with a backslash' },
  { id: 'a3', text: `--password='a'"${S}${NL}"${NL}`, note: '#194 A-3 marker inside the glued part on line 1' },
  { id: 'issue-short', text: `--password=''a'${NL}${q(9984)}${NL}${S}${NL}`, note: 'issue #213 shortened form' },
  { id: 'glued-double', text: `password='a'"${NL}${S}${NL}`, note: 'design row: glued double quote does not close' },
  { id: 'closed-later', text: `--password='a${NL}${q(100)}${NL}${S}${NL}end'${NL}`, note: 'closing quote on a later line' },
  { id: 'closed-later-2', text: `--password='a${NL}${q(100)}${NL}${S}${NL}end'${NL}x${NL}`, note: 'closing quote later, text after it' },
  { id: 'closed-same', text: `--password='${S}'${NL}${S}${NL}`, note: 'closed value, marker echoed on the next line' },
  { id: 'empty-quotes', text: `password=''${NL}${S}${NL}`, note: 'empty quoted value' },
  { id: 'open-empty', text: `password='${NL}${S}${NL}`, note: 'only an opening quote' },
  { id: 'overmask', text: `password='a${NL}build ok${NL}all tests passed${NL}`, note: 'design over-mask example' },
  { id: 'key-before', text: `note before password='a${NL}${S}${NL}`, note: 'text before the key must stay' },
  { id: 'prose-apostrophe', text: `don't worry, the build passed${NL}${S}${NL}`, note: 'apostrophe in prose (no key)' },
  { id: 'prose-quoted', text: `He said "the password is long" and left.${NL}${S}${NL}`, note: 'prose in quotes after a key word' },
  { id: 'url-port', text: `https://host:8080/path@v2${NL}${S}${NL}`, note: 'port URL and an at sign' },
  { id: 'git-scp', text: `git@github.com:owner/repo.git${NL}${S}${NL}`, note: 'scp-like git remote' },
  { id: 'mail', text: `mail ${S}@example.test before noon`, note: 'address containing the marker' },
  { id: 'nested-single', text: `password="a'b" done${NL}${S}${NL}`, note: 'nested single quote inside double quotes' },
  { id: 'nested-double', text: `password='a"b' done${NL}${S}${NL}`, note: 'nested double quote inside single quotes' },
  { id: 'open-after-closed', text: `password='x'${NL}token='a${NL}${S}${NL}`, note: 'closed value then an open one' },
  { id: 'two-open', text: `token='a${NL}password='b${NL}${S}${NL}`, note: 'two open quotes' },
  { id: 'open-in-closed', text: `password='x token='a${NL}${S}${NL}`, note: 'open-looking key inside a closed value' },
  { id: 'quote-in-url', text: `https://u:p@host/p?password='a${NL}${S}${NL}`, note: 'key-like query inside a URL' },
  { id: 'authorization-open', text: `Authorization: Bearer 'a${NL}${S}${NL}`, note: 'header then an open quote' },
  { id: 'crlf', text: `--password='a\r\n${S}\r\n`, note: 'CRLF line endings' },
  { id: 'open-at-end', text: `--password='${S}`, note: 'open quote, no newline, marker is the rest' },

  // ---- #214: recurrence ----
  { id: 'e-url', text: `https://u:${S}@host echo ${S}`, note: 'userinfo value echoed' },
  { id: 'e-assign', text: `password=${S} echo ${S}`, note: 'assignment value echoed' },
  { id: 'e-lines', text: `password=${S}${NL}echo ${S}${NL}`, note: 'echo on the next line' },
  { id: 'e-before', text: `echo ${S} password=${S}`, note: 'echo before the declaration' },
  { id: 'e-2', text: `password=ab echo ab and abc`, note: '2-char value echoed' },
  { id: 'e-1', text: `password=a echo a file`, note: '1-char value echoed' },
  { id: 'e-3', text: `password=abc echo abc`, note: '3-char value echoed' },
  { id: 'e-word', text: `password=Zq24 echo xZq24y`, note: 'value as part of another word' },
  { id: 'e-case', text: `password=${S} echo zq24zq`, note: 'case difference' },
  { id: 'e-4word', text: `password=abcd echo xabcdy`, note: '4-char value inside another word' },
  { id: 'e-bearer', text: `Authorization: Bearer one-secret`, note: 'collected value widens in place' },
  { id: 'e-json-colon', text: `curl -u :secret {"command":"x"}`, note: 'colon collected from curl, JSON colon' },
  { id: 'e-short-common', text: `password=docker echo docker daemon run`, note: '4-char common word as value' },
  { id: 'e-prefix', text: `password=${S} echo ${S.slice(0, 4)}`, note: '4-char prefix of the value echoed' },
  { id: 'e-unicode', text: `password=パスワード echo パスワード です`, note: 'non-ASCII value' },
  { id: 'e-space-quoted', text: `password="two words" echo two words`, note: 'quoted value with a space' },
  { id: 'e-multi', text: `token=${S} password=${S} echo ${S}`, note: 'same value under two keys' },
  { id: 'e-partial-overlap', text: `password=abcd echo abcde`, note: 'value is a prefix of the echoed word' },
  { id: 'e-newline-value', text: `password='${S}${NL}${S}'${NL}`, note: 'multi-line quoted value' },

  // ---- existing-test counterexamples (task 3) ----
  { id: 'k-curl', text: `curl -u${NL}mailto:ops@example.test`, note: 'K counterexample' },
  { id: 'o-curl', text: `curl -u${NL}user:${NL}run`, note: 'O counterexample' },
  { id: 'o-user-colon', text: `user: is plain`, note: 'O: plain user:' },
  { id: 'r-url', text: `https://token:,@.token:,https://token:a@a`, note: 'R counterexample' },
  { id: 'fixture-known', text: `echoed --token="\\\u2028Zq0Zq"-u a:b--password --password Zq0Zqa`, note: 'fixture: known values never show what the patterns hide (backslash + U+2028)' },
  { id: 'fixture-known-space', text: `echoed --token="\\ Zq0Zq"-u a:b--password --password Zq0Zqa`, note: 'same with a space after the backslash' },
  { id: 'bs-newline-in-closed', text: `password='a\\${NL}b' tail${NL}${S}${NL}`, note: 'backslash before a newline inside a value that closes' },
  { id: 'emoji-value', text: `password=😀😀😀😀 echo 😀😀😀😀`, note: 'surrogate-pair value echoed' },
  { id: 'u2028-open', text: `password="a\\\u2028b" tail${NL}${S}${NL}`, note: 'escaped U+2028 inside a value that would close' },
  { id: 'k-shrunk', text: `https://host:443/path${NL}curl -u${NL}https://host:443/path${NL}build`, note: 'K shrunk counterexample' },
  { id: 'o-shrunk', text: `curl -u${NL}https://host:443/path${NL}https://host:443/path`, note: 'O shrunk counterexample' },
  { id: 'r-token', text: `token=token=`, note: 'R shrunk counterexample' },
  { id: 'header-open-cookie', text: `Cookie: session='a${NL}${S}${NL}`, note: 'header key with an open quote' },
  { id: 'header-open-session', text: `session_id: 'a${NL}${S}${NL}`, note: 'session id with an open quote' },
  { id: 'closed-far-quote', text: `--password='a${NL}${q(10020)}'${NL}${S}${NL}`, note: 'closing quote 10,020 chars later' },
  { id: 'closed-far-double', text: `password="a${NL}${q(9984)}"${NL}${S}${NL}`, note: 'double quote closes far away' },
  { id: 'closed-far-colon', text: `password: 'a${NL}${q(9984)}'${NL}${S}${NL}`, note: 'colon, quote closes far away' },
  { id: 'e-keyword', text: `password=token echo token=abc`, note: '4-char value equal to a key name' },
  { id: 'e-command-word', text: `password=echo echo echo hello`, note: '4-char value equal to a command word' },
  { id: 'e-url-value', text: `password=https://host:443/path echo https://host:443/path`, note: 'URL as a value, echoed' },
  { id: 'e-mail-value', text: `password=ops@example.test echo ops@example.test ok`, note: 'address as a value, echoed' },
  { id: 'e-word-before', text: `docker password=docker`, note: 'value same as a word before the key' },
  { id: 'e-only-place', text: `password=abcd end`, note: '4-char value that appears once' },
  { id: 'option-space-single', text: `--password 'a${NL}${S}${NL}`, note: 'option with a space, open quote' },
  { id: 'option-space-double', text: `--password "a${NL}${S}${NL}`, note: 'option with a space, open double quote' },
  { id: 'option-space-closed', text: `--password 'x' end${NL}${S}${NL}`, note: 'option with a space, closed' },
  { id: 'json-normal', text: `{"password":"a${NL}${S}${NL}`, note: 'plain JSON, open quote' },
  { id: 'e-prefix-end', text: `password=${S} echo Zq24`, note: '4-char prefix of the value at the end' },
  { id: 'e-prefix-end-short', text: `password=${S} echo Zq2`, note: '3-char prefix of the value at the end' },
  { id: 'e-exclusion-swallow', text: `password=${S} token=ab ab Zq24`, note: 'short recurrence plus a 4-char prefix leak' },
  { id: 'e-case-word', text: `password=${S} echo xzq24zqy`, note: 'case variant inside a word' },
  { id: 'k-named', text: `ops@example.test${NL}curl -u${NL}mailto:ops@example.test`, note: 'K counterexample named by the design' },
  { id: 'o-named', text: `user:${NL}curl -u${NL}user:`, note: 'O counterexample named by the design' },
  { id: 'e-short-word', text: `password=abc echo xabcy`, note: '3-char value inside another word' },
];
const c213: [string, string[]][] = [
 ['T1 main open + q100', [`--password='a${NL}${q(100)}${NL}`, `${S}${NL}`]],
 ['T2 main open + q10020', [`--password='a${NL}${q(10020)}${NL}`, `${S}${NL}`]],
 ['T3 dq', [`password="a${NL}${S}${NL}`]],
 ['T4 colon', [`password: 'a${NL}${S}${NL}`]],
 ['T5 escaped', [`password='a\\'${NL}${S}${NL}`]],
 ['T6 closes later', [`--password='a${NL}${q(100)}${NL}`, `${S}${NL}`, `end'${NL}`]],
 ['T7 issue shape', [`--password=''a'${NL}${q(9984)}${NL}`, `${S}${NL}`]],
 ['G1 glued dq', [`password='a'"${NL}${S}${NL}`]],
 ['G2 empty+glued', [`--password=""'a${NL}${S}${NL}`]],
 ['O1 option sq', [`--password 'a${NL}${S}${NL}`]],
 ['O2 option dq', [`--password "a${NL}${S}${NL}`]],
 ['O3 -p sq', [`-p 'a${NL}${S}${NL}`]],
 ['O4 -p dq', [`sshpass -p "a${NL}${S}${NL}`]],
 ['O5 -p glued', [`mysql -p'a${NL}${S}${NL}`]],
 ['O6 option glued open', [`--password ''a'${NL}${S}${NL}`]],
 ['X1 bs-nl closed', [`password='a\\${NL}b' tail${NL}${S}${NL}`]],
 ['X2 bs-LS closed', [`password="a\\${LS}b" tail${NL}${S}${NL}`]],
 ['X3 bs-nl secret inside', [`password='a\\${NL}${S}'${NL}`]],
 ['X4 bs-LS secret inside', [`password="a\\${LS}${S}"${NL}`]],
 ['X5 fixture', [`echoed --token="\\${LS}Zq0Zq"-u a:b--password --password Zq0Zqa`]],
 ['J1 daemon alone', [`request body {"cmd":"login password=\\"${S}\\""}${NL}`]],
 ['J2 daemon + ordinary', [`request body {"cmd":"login password=\\"${S}\\""}${NL}`, `ordinary next${NL}`]],
 ['J3 daemon + closes', [`request body {"cmd":"login password=\\"${S}\\""}${NL}`, `next "x" line${NL}`]],
 ['W1 enclosing echo', [`echo "token='abc'"${NL}`, `next line${NL}`]],
 ['W2 json cmd', [`{"cmd":"x --password='abc'"}${NL}`, `log${NL}`]],
 ['W3 sh -c', [`sh -c 'x --token="abc"'${NL}`, `log${NL}`]],
 ['W4 echo && echo', [`echo "token='abc'" && echo "done"${NL}`, `log${NL}`]],
 ['W5 enclosing alone', [`echo "token='abc'"${NL}`]],
 ['F1 T-16f', [`password='a${NL}build ok${NL}all tests passed${NL}`]],
 ['J4 json escaped open', [`{"body":"{\\"password\\":\\"a${NL}${S}${NL}`]],
 ['J5 token esc open', [`token=\\"a${NL}${S}${NL}`]],
 ['K1 empty closed', [`password=''${NL}${S}${NL}`]],
 ['K2 open at end', [`password='${S}`]],
 ['K3 json \\n', [`{"password":"a\\n${S}"}`]],
 ['P1 prose', [`He said "the password is long" and left.${NL}${S}${NL}`]],
 ['P2 dont', [`don't worry, the build passed${NL}${S}`]],
 ['P3 url', [`https://host:8080/path@v2${NL}git@github.com:owner/repo.git${NL}mail ${S}@example.test before noon`]],
 ['P4 mkdir open', [`mkdir -p 'a b${NL}next${NL}`]],
 ['P5 ports', [`ssh -p 22 host${NL}docker run -p 8080:80 img${NL}mkdir -p 'my dir'${NL}`]],
 ['P6 closed -p', [`sshpass -p '${S}' ssh h${NL}mysql -p'${S}' db${NL}`]],
 ['P7 nested', [`password="a'b" done${NL}password='a"b' done${NL}note before password='a${NL}${S}${NL}`]],
 ['H1 header', [`Authorization: Bearer 'a${NL}${S}${NL}`]],
 ['H2 cookie', [`Cookie: session='a${NL}${S}${NL}`]],
 // #214
 ['E1 userinfo echo', [`https://u:${S}@host echo ${S}`]],
 ['E2 assign echo', [`password=${S} echo ${S}`]],
 ['E3 two lines', [`password=${S}${NL}`, `echo ${S}${NL}`]],
 ['E4 before decl', [`echo ${S} password=${S}`]],
 ['E4b before decl lines', [`echo ${S}${NL}`, `password=${S}${NL}`]],
 ['E5 short ab', [`password=ab echo ab and abc`]],
 ['E6 short a', [`password=a echo a file`]],
 ['E7 word part', [`password=Zq24 echo xZq24y`], ],
 ['E8 case', [`password=${S} echo zq24zq`]],
 ['E9 bearer', [`Authorization: Bearer one-secret${NL}echo one-secret`]],
 ['E10 tail prefix', [`password=${S} echo Zq24`]],
 ['E11 mixed', [`password=${S} token=ab ab Zq24`]],
 ['E12 three', [`password=abc echo abc`]],
 ['E13 mailto', [`ops@example.test${NL}curl -u${NL}mailto:ops@example.test`]],
 ['E14 user:', [`user:${NL}curl -u${NL}user:`]],
 ['E15 docker', [`password=docker echo docker daemon run`]],
 ['E16 token=token=', [`token=token=`]],
];
export function fixedCases(): Case[] {
  const out: Case[] = [];
  for (const c of readerCases) out.push({ id: `rc-${c.id}`, writes: [c.text], secrets: c.id === 'e-word' ? ['Zq24'] : markerOf(c.text) });
  for (const [name, writes] of c213) out.push({ id: `c213-${name}`, writes, secrets: name.startsWith('E7') ? ['Zq24'] : markerOf(writes.join('')) });
  // #194 table A (writes per line)
  const A: [string, string[]][] = [
    ['A-1', [`--password='a'"b${NL}`, `c"${NL}`]],
    ['A-2', [`--password='a'"${NL}`, `c"${NL}`]],
    ['A-3', [`--password='a'"${S}${NL}`, `"${NL}`]],
    ['A-4', [`--password='a'"b${NL}`, `${S}"${NL}`]],
    ['A-5', [`--password='a'"b${NL}`, `${S}${NL}`, `c"${NL}`]],
    ['A-6', [`--password='a'"${NL}`, `${S}${NL}`, `"${NL}`]],
    ['A-7', [`--password='a'"b\\${NL}`, `${S}"${NL}`]],
    ['A-8', [`request body {"cmd":"login password=\\"${S}\\""}${NL}`, `next "x" line${NL}`]],
    ['D1', [...`request body {"cmd":"login password=\\"${S}\\""}${NL}`]],
    ['J-2', [`request body {"cmd":"login password=\\"a\\""}${NL}`, `${S}"${NL}`]],
    ['J-3', [`request body {"cmd":"login password=\\"a\\""}${NL}`, `x${NL}`, `${S}"${NL}`]],
    ['J-4', [`request body {"cmd":"login password=\\"a\\""${S}${NL}`, `"${NL}`]],
    ['J-5', [`request body {"cmd":"login password=\\"a\\""}${NL}`, `request body {"cmd":"login password=\\"${S}\\""}${NL}`]],
    ['J-6', [`request body {"cmd":"login password=\\"a\\""}${NL}`, `${S}${NL}`]],
    ['B-1', [`password="a${NL}`, `${S}"${NL}`]],
    ['B-2', [`password='a${NL}`, `b${NL}`, `${S}'${NL}`]],
    ['B-3', [`token=\\"a${NL}`, `${S}\\"${NL}`]],
    ['B-4', [`--password=''a'${NL}`, `${S}${NL}`, `end'${NL}`]],
    ['B-5', [`--password=''a'${NL}`, `${S}${NL}`]],
    ['B-6', [`password='a${NL}`, `${S}${NL}`]],
    ['B-7', [`password='a'"${NL}`, `${S}${NL}`]],
    ['E-1', [`echo "token='${S}'"${NL}`, `next${NL}`]],
    ['E-2', [`password=\\")${NL}`, `${S}\\"${NL}`]],
    ['A1', [`P--password=''a'${NL}${q(10020)}${NL}`, `${S}${NL}`, `end'${NL}`]],
    ['A2', [`P--password='a${NL}${q(10020)}${NL}`, `${S}${NL}`, `end'${NL}`]],
    ['C2', [`--password='a${NL}${q(10020)}${NL}`, `${S}${NL}`]],
    ['C3', [`--password='a${NL}${q(10020)}${NL}`, `${S}${NL}`, `end'${NL}`]],
    ['C4', [`--password=''a'${NL}${q(9984)}${NL}`, `${S}${NL}`]],
    ['C5', [`token="${'Q'.repeat(10000)}`, `ordinary tail${NL}`]],
  ];
  for (const [name, writes] of A) out.push({ id: `tA-${name}`, writes, secrets: markerOf(writes.join('')) });
  // #194 rule J tails: a closed value then a glued quote and the 12 tail characters, secret on the next line
  for (const tail of ['"', "'", '\\', ']', '}', ')', ',', ';', ' ', '\t', '\r', '']) {
    for (const head of [`--password='a'`, `password='a'`, `{"cmd":"x password=\\"a\\"`, `echo "token='abc'`]) {
      for (const glue of ['"', "'", '']) out.push({ id: `J-${JSON.stringify(head + glue + tail)}`, writes: [`${head}${glue}${tail}${NL}`, `${S}${NL}`, `end${NL}`], secrets: [S] });
    }
  }
  // table K (#215): forced cut inside a shape
  const K: [string, string][] = [
    ['sk', `sk-${S}${fake(8)}`], ['ghp', `ghp_${S}${fake(8)}`], ['github_pat', `github_pat_${S}${fake(16)}`],
    ['xoxb', `xoxb-${S}-${fake(8)}`], ['xapp', `xapp-${S}-${fake(8)}`], ['hf', `hf_${S}${fake(16)}`],
    ['AIza', `AIza${S}${fake(24)}`], ['AKIA', AKIA_SHAPE],
    ['jwt', `eyJ${S}${fake(8)}.eyJ${fake(8)}.${fake(8)}`], ['password=', `password=${S}${fake(8)}`],
    ['password="', `password="${S}${fake(8)}"`], ['token: ', `token: ${S}${fake(8)}`], ['--password ', `--password ${S}${fake(8)}`],
    ['Bearer ', `Bearer ${S}${fake(8)}`], ['?token=', `https://h/?token=${S}${fake(8)}`], ['userinfo', `https://alice:${S}${fake(8)}@host`],
    ['Authorization: Bearer ', `Authorization: Bearer ${S}${fake(8)}`], ['glpat', `glpat-${S}${fake(16)}`],
  ];
  for (const [name, shape] of K) {
    const secret = name === 'AKIA' ? AKIA_SHAPE : S;
    for (let k = 1; k < shape.length; k++) {
      out.push({ id: `K-${name}-${k}`, writes: [`${'x'.repeat(10000 - k)} ${shape.slice(0, k)}`, `${shape.slice(k)} end${NL}`], secrets: name === 'AKIA' ? ['ZQ24ZQ'] : [secret] });
    }
  }
  // #231 -p
  for (const t of [`sshpass -p '${S}' ssh h`, `sshpass -p "${S}" ssh h`, `mysql -p'${S}' db`, `mysql -p"${S}" db`, `mysql -p${S} db`, `sshpass -p ${S} ssh h`, `mysql -u root -p${S} -h db`]) out.push(one(`p-${t}`, t + NL, [S]));
  // #234 Authorization: Bearer ⏎ + long value + secret, 4 KiB writes; and short value
  {
    const text = `Authorization: Bearer ${NL}${fake(21000)}${S}${NL}after${NL}`;
    const writes: string[] = [];
    for (let k = 0; k < text.length; k += 4096) writes.push(text.slice(k, k + 4096));
    out.push({ id: '234-long-4k', writes, secrets: [S] });
    out.push({ id: '234-long-one', writes: [text], secrets: [S] });
    out.push({ id: '234-short', writes: [`Authorization: Bearer ${NL}`, `${S}${fake(8)}${NL}`], secrets: [S] });
    out.push({ id: '234-short-one', writes: [`Authorization: Bearer ${NL}${S}${fake(8)}${NL}`], secrets: [S] });
  }
  // #232 --user=" ⏎
  for (const opt of ['--user="', '-u "', '--user "', '-u"']) {
    out.push({ id: `232-${opt}`, writes: [`curl ${opt}${NL}`, `ab:${S}"${NL}`], secrets: [S] });
    out.push({ id: `232-one-${opt}`, writes: [`curl ${opt}${NL}ab:${S}"${NL}`], secrets: [S] });
  }
  // quoted header keys, outer quotes, and the over-redaction corpus shapes
  for (const key of ['cookie', 'Cookie', 'authorization', 'Authorization', 'set-cookie', 'session_id', 'proxy-authorization']) {
    for (const [o, c] of [['"', '"'], ["'", "'"], ['\"', '\"']]) {
      for (const value of [`sid=${S}; Path=/`, `Bearer ${S}abcdefgh`, S]) {
        out.push(one(`hk-${key}-${o}-${value}`, `{${o}${key}${c}:${o}${value}${c},"next":"x"}`, [S]));
        out.push(one(`hk2-${key}-${o}-${value}`, `${o}${key}${c} = ${o}${value}${c} end`, [S]));
      }
    }
  }
  for (const t of [
    `echo 'password: ' "${S}"`, `echo 'password: ' foo ${S} 'bar'`, `echo "token: " '${S}'`, `echo "token: " x ${S}"`,
    `echo 'password: ' "x` + NL + `${S}`, `echo "--password " '${S}`, `sh -c 'x --token="${S}"'` + NL + 'log',
    `{"msg":"see https://x-access-token:${S}@github.com/o/r.git"}`, `[daemon] mysql -u root -p${S} -h db`,
  ]) out.push(one(`oq-${t}`, t, [S]));
  // #212 / #218 / #219 / #214
  for (const t of [
    `_https://u:@@${S}@host`, `1https://u:@@${S}@host`, `https://u:@@${S}@`, `https://u:@pa55${S}@`,
    `https://u:${L}@${S}@host`, `https://u:${L}@a;${S}@host`, `https://u:${L}@a,${S}@host`,
    `https://u:@@${S}@host`, `redis://:${S}@host`, `https://u:${S}@host echo ${S}`, `https://u:@@${S}@host echo ${S}`,
    `password=${S} echo ${S}`, `echo ${S} password=${S}`, `Authorization: Bearer one-${S} and one-${S}`,
  ]) out.push(one(`iss-${t}`, t, markerOf(t)));
  return out;
}

// ---- random fragments, several writes ----
export function randomCases(count: number, seed0 = 0x5eed): Case[] {
  const rand = lcg(seed0).pick;
  const pick = <X>(xs: readonly X[]): X => xs[rand(xs.length)]!;
  const frags = [
    'password=', 'token: ', '--password ', '--token=', 'Authorization: Bearer ', 'Cookie: ', 'Bearer ', 'curl -u ', '--user=',
    'https://', 'u:', '@', '@@', 'host', '/path', '?token=', '&key=', ';', ',', ' ', NL, '"', "'", '\\"', '\\', '=', ':',
    'echo ', 'x', 'abc', '{"password":"', '"}', 'sshpass -p ', 'mysql -p', 'sk-', 'ghp_', 'eyJ', '.', 'session_id=', 'api_key:',
    '{"cookie":"', '\'token\': ', '\\"token\\":\\"', '-u', '-p', '--proxy-user ', 'Proxy-Authorization: Basic ', 'Set-Cookie: ', 'redis://', ':', '@host', 'echo "', "echo '",
    '-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----', 'xoxb-', 'AKIA', 'glpat-', '?sig=', '&signature=', '\r\n', '\\\\', '`',
    LS, '\t', 'mailto:ops@example.test', 'git@github.com:o/r.git',
  ];
  const out: Case[] = [];
  for (let i = 0; i < count; i++) {
    const parts: string[] = [];
    const len = 3 + rand(8);
    const secretAt = rand(len);
    for (let k = 0; k < len; k++) {
      parts.push(pick(frags));
      if (k === secretAt) parts.push(pick(MARKERS) + (rand(2) ? fake(rand(12)) : ''));
    }
    const text = parts.join('');
    out.push({ id: `rnd-${i}`, writes: [text], secrets: markerOf(text) });
  }
  return out;
}

// ---- #194 stream families (11/29 addition). `given` writes only; previews are compared too. ----
export function families194(): Case[] {
  const out: Case[] = [];
  const v = (n: number) => 'v'.repeat(n);
  // D: 3,120 = heads 10 × mids 13 × tails 6 × newline 2 × position 2
  const heads = [`--password=''`, `--password='a'`, `password=''`, `password=""`, `token="a"`, `--password='`, `password="`, `password=\\"`, `token='a'"`, `echo "token='a'`];
  const mids = [`\\'`, `\\\\'`, `\\\\\\'`, `\\"`, `\\\\"`, `\\\\\\"`, `\\'v`, `v\\'`, `\\'\\'`, `\\'"`, `\\"'`, `\\`, `\\\\`];
  const tails = [` ${S} end'${NL}`, ` ${S} end"${NL}`, `${S}'${NL}`, `${S}"${NL}`, ` ${S}\\"${NL}`, `${S}${NL}`];
  heads.forEach((h, hi) => mids.forEach((m, mi) => tails.forEach((t, ti) => {
    for (const nl of ['', NL]) for (const atEnd of [true, false]) {
      const body = atEnd ? v(10010) + m : v(5000) + m + v(5010);
      out.push({ id: `D-${hi}-${mi}-${ti}-${nl ? 'n' : ''}${atEnd ? 'e' : 'm'}`, writes: [h + body + nl, t, `after${NL}`], secrets: [S] });
    }
  })));
  // C: keys inside the part a truncation would drop (FS6p `-u`)
  const openHeads = [`token="a`, `token=\\"a`, `password="a`, `--password='a`, `password='a`];
  const keys = [` token=`, ` -u `, ` https://u:`, ` password=`, `${NL}--user="`, ` --password='`];
  const ctails = [`@${S}${NL}`, `:${S}${NL}`, `"${S}${NL}`, `'${S}${NL}`, `${NL}${S}${NL}`, `\\"${S}${NL}`, `:${S}"${NL}`, `b:${S}"${NL}`];
  openHeads.forEach((h, hi) => keys.forEach((k, ki) => ctails.forEach((t, ti) => {
    for (const nl of ['', NL]) out.push({ id: `C-${hi}-${ki}-${ti}-${nl ? 'n' : ''}`, writes: [h + v(5000) + k + v(5010) + nl, t, `after ${S}${NL}`], secrets: [S] });
  })));
  // E: open daemon / JSON-escaped lines followed by 105 JSON lines, 4 KiB and per-line writes
  const dheads = [`request body {"cmd":"login token=\\"a`, `request body {"cmd":"login password=\\"a`, `{"body":"{\\"password\\":\\"a`, `--password=''v\\'`];
  const jlines = [`{"x":"it\\'s"}`, `\\\\\\\\`, `a\\"b`, `\\"}`, `"}`, `'`];
  const etails = [`${S}${NL}`, `${S}"${NL}`, `${S}\\"${NL}`, `${S}'${NL}`, ` end ${S}${NL}`, `\\"}${S}${NL}`];
  dheads.forEach((h, hi) => jlines.forEach((j, ji) => etails.forEach((t, ti) => {
    const lines = [h + NL, ...Array.from({ length: 105 }, () => `${j} ${'q'.repeat(80)}${NL}`), t, `after${NL}`];
    const text = lines.join('');
    const four: string[] = []; for (let k = 0; k < text.length; k += 4096) four.push(text.slice(k, k + 4096));
    out.push({ id: `E-${hi}-${ji}-${ti}-lines`, writes: lines, secrets: [S] });
    out.push({ id: `E-${hi}-${ji}-${ti}-4k`, writes: four, secrets: [S] });
  })));
  // KU (#232) and the seed 756762337 curl shapes, per line and per character
  const ku = [`-u\r${NL}ab:${S}${NL}`, `curl -u${NL}ab:${S}${NL}`, `--user="${NL}${S}"${NL}`, `--user='${NL}${S}'${NL}`, `--user=\\"${NL}${S}\\"${NL}`, `curl -u\r${NL}user:${S}${NL}`,
    `--user="3vlnme--8eu\r${NL}r:${S}+d14#"`, `--user="ab\r${NL}r:${S}+d"${NL}`, `--user=\\"ab\r${NL}r:${S}:v\\"${NL}`, `--user="ab${NL}r:${S}+d"${NL}`,
    `tokens are counted${NL}[TOKEN=token :&password=" "-u\r${NL}${S};"Cookie: x`];
  ku.forEach((t, i) => {
    out.push({ id: `KU-${i}-lines`, writes: t.split(/(?<=\n)/), secrets: [S] });
    out.push({ id: `KU-${i}-chars`, writes: [...t], secrets: [S] });
    out.push({ id: `KU-${i}-one`, writes: [t], secrets: [S] });
  });
  return out;
}

// ---- advisor round: long closed values with spaces across a forced cut; sources with keys ----
export function familiesExtra(): Case[] {
  const out: Case[] = [];
  const body = 'word '.repeat(2500) + S;
  const heads: [string, string][] = [['password="', '"'], ['{"cmd":"x token=\\"', '\\"'], ['--password "', '"'], ['curl -u "user:', '"'], ["token='", "'"], ['Authorization: Bearer ', '']];
  for (const [h, close] of heads) for (const follow of [',next', ';x', ' end', '', '"}']) {
    const first = h + body + close + follow;
    out.push({ id: `X-${h}-${follow}-two`, writes: [first, NL, `after${NL}`], secrets: [S] });
    const all = first + NL + `after${NL}`;
    const four: string[] = []; for (let k = 0; k < all.length; k += 4096) four.push(all.slice(k, k + 4096));
    out.push({ id: `X-${h}-${follow}-4k`, writes: four, secrets: [S] });
  }
  return out;
}
export type SourceCase = { id: string; source: unknown; later: string[]; secrets: string[] };
export function sourceCases(): SourceCase[] {
  const sources: [string, unknown][] = [
    ['cookie', { cookie: `sid=${S}; Path=/` }], ['Cookie', { Cookie: `${S}; Path=/` }], ['set-cookie[]', { headers: { 'set-cookie': [`a=${S}; Path=/`] } }],
    ['authorization', { authorization: `Bearer ${S}` }], ['token', { token: S }], ['env', { env: { API_KEY: S } }], ['args', { args: ['--password', S] }],
    ['command', { command: `curl -u u:${S} https://h/x` }], ['url', { url: `https://u:@@${S}@host` }], ['string', `token=${L};token=${S};token=${L}`],
    ['nested', { a: { b: { password: `"${S}"` } } }], ['short', { password: 'ab' }],
  ];
  const later = [[`echo ${S}`], [S], [`x ${S} y${NL}`, `again ${S}${NL}`], [`echo ab and ${S}`]];
  const out: SourceCase[] = [];
  for (const [name, source] of sources) later.forEach((l, i) => out.push({ id: `src-${name}-${i}`, source, later: l, secrets: [S] }));
  return out;
}
