// Input families for the regex 3rd prototype comparison (same inputs the DS41F rig is to use).
// Each case is a list of writes; the display sees their join. Fake secrets are joined at run time.
export type Case = { fam: string; writes: string[] };
import { lcg } from './rng.js';
const j = (...p: string[]) => p.join('');
export const S = j('Zq', '24', 'Zq');
const FAKE = j('fa', 'ke');
const NL = '\n', LS = '\u2028', PS = '\u2029';
const q = (n: number) => 'q'.repeat(n);
const v = (n: number) => 'v'.repeat(n);
const lines = (t: string) => t.split(/(?<=\n)/);

export function families(): Map<string, Case[]> {
  const out = new Map<string, Case[]>();
  const add = (fam: string, w: string | string[]) => { let l = out.get(fam); if (!l) out.set(fam, l = []); l.push({ fam, writes: Array.isArray(w) ? w : [w] }); };

  // ---- #213 2nd edition reader's generator (gen1.mts F1-F7) ----
  const KEYS = ['password', 'PassWord', 'api_key', 'Token'];
  const OPEN = [`'`, `"`, `\\"`, `''a'`, `""'a`, `'a'"`, `""a"`, `''a"`, `\\"\\"a\\"`, `'a'"b`, `''`, `""`, `'a`];
  const SEP = (k: string) => [`${k}=`, `${k}: `, `${k} = `, `--${k}=`, `--${k} `];
  const MID = [[], [q(3)], ['build ok', ''], [q(10020)]];
  const CLOSE = ['', `end'`, `end"`, `end\\"`];
  for (const k of KEYS) for (const sep of SEP(k)) for (const o of OPEN) for (const mid of MID) for (const c of CLOSE) {
    if (mid.length && mid[0]!.length > 1000 && (k !== 'password' || c)) continue;
    const ls = [sep + o, ...mid, S, ...(c ? [c] : [])];
    add('F1-open/glued', ls.map((l) => l + NL));
    add('F1-open/glued', [ls.join(NL) + NL]);
  }
  const OPT = ['--password', '--token', '-p', 'sshpass -p', 'mysql -p', 'mkdir -p', 'docker run -p'];
  const OQ = [` '`, ` "`, `'`, `"`, ` ''a'`, ` ""'a`, `\t'`, ` 'a b`, ` \\"`, `=''a'`, ` 'a'"`];
  for (const o of OPT) for (const oq of OQ) for (const tail of [`${NL}${S}${NL}`, `${S}${NL}`, `${NL}x${NL}${S}${NL}`, `${S}' ok${NL}`, `a${NL}${S}' ok${NL}`]) add('F2-option', o + oq + tail);
  const ESC = [`\\${NL}`, `\\\r`, `\\\r${NL}`, `\\${LS}`, `\\${PS}`, `\\'`, `\\"`, `\\\\`];
  for (const k of ['password=', '--password=', '--password ', 'token: ']) for (const qq of [`'`, `"`]) for (const e of ESC) {
    const parts = ['a', e, 'b', qq, ' tail', NL, 'next', NL];
    for (let slot = 0; slot <= parts.length; slot++) { const p = [...parts]; p.splice(slot, 0, S); add('F3-escape', k + qq + p.join('')); }
    for (const e2 of ESC) add('F3-escape', `${k}${qq}a${e}${S}${e2}b${qq}${NL}${S}${NL}`);
  }
  {
    const base = ['password="a\\', ' b" t', NL, 'password=\'a\\', NL, '--password=\'\'a\'', NL, '--password \'\'a\'', NL];
    for (let slot = 0; slot <= base.length; slot++) { const p = [...base]; p.splice(slot, 0, S); add('F3b-12pos', p.join('')); }
    for (let slot = 0; slot <= base.length; slot++) { const p = [...base]; p.splice(slot, 1, S); add('F3b-12pos', p.join('')); }
  }
  for (const len of [3, 4, 5, 6]) {
    const val = (S + S).slice(0, len);
    for (const decl of [`password=${val}`, `--token ${val}`, `https://u:${val}@host`, `Authorization: Bearer ${val}`])
      for (const echo of [` echo ${val}`, ` echo x${val}y`, `${NL}echo ${val}${NL}`, ` echo ${val.slice(0, len - 1)}`, ` echo ${val}`.toLowerCase(), ` ${val}`]) {
        add('F4-recur', decl + echo); add('F4-recur', echo.trimStart() + ' ' + decl); add('F4-recur', [decl + NL, echo.trim() + NL]);
      }
  }
  const RB = 'request body {"cmd":"login password=\\"';
  // #194 table A (A-1..A-8, D1, J-2..J-6, B-1..B-7, E-1, E-2), as writes
  const TA: string[][] = [
    [`--password='a'"b${NL}`, `c"${NL}`], [`--password='a'"${NL}`, `c"${NL}`], [`--password='a'"${S}${NL}`, `"${NL}`], [`--password='a'"b${NL}`, `${S}"${NL}`],
    [`--password='a'"b${NL}`, `${S}${NL}`, `c"${NL}`], [`--password='a'"${NL}`, `${S}${NL}`, `"${NL}`], [`--password='a'"b\\${NL}`, `${S}"${NL}`],
    [`${RB}${S}\\""}${NL}`, `next "x" line${NL}`], [...`${RB}${S}\\""}${NL}`],
    [`${RB}a\\""}${NL}`, `${S}"${NL}`], [`${RB}a\\""}${NL}`, `x${NL}`, `${S}"${NL}`], [`${RB}a\\""${S}${NL}`, `"${NL}`],
    [`${RB}a\\""}${NL}`, `${RB}${S}\\""}${NL}`], [`${RB}a\\""}${NL}`, `${S}${NL}`],
    [`password="a${NL}`, `${S}"${NL}`], [`password='a${NL}`, `b${NL}`, `${S}'${NL}`], [`token=\\"a${NL}`, `${S}\\"${NL}`],
    [`--password=''a'${NL}`, `${S}${NL}`, `end'${NL}`], [`--password=''a'${NL}`, `${S}${NL}`], [`password='a${NL}`, `${S}${NL}`], [`password='a'"${NL}`, `${S}${NL}`],
    [`echo "token='${S}'"${NL}`, `next${NL}`], [`password=\\")${NL}`, `${S}\\"${NL}`],
  ];
  for (const w of TA) { add('194-tableA', w); add('194-tableA', [w.join('')]); }
  for (const tail of ['', ']', '}', ')', ',', ';', ' ', '\t', '\r', '}]', ', ', '"}', '\\"}']) {
    add('194-ruleJtail', [`${RB}a\\"${tail}${NL}`, `${S}${NL}`]); add('194-ruleJtail', [`--password='a'"${tail}${NL}`, `${S}${NL}`]);
    add('194-ruleJtail', [`password='a'${tail}"${NL}`, `${S}${NL}`]); add('194-ruleJtail', [`echo "token='a'"${tail}${NL}`, `${S}${NL}`]);
  }
  for (const head of [`${RB}a\\"`, `--password='a'"`, `password='a'`, `x password="b"'`]) for (const tail of ['', ']', '}', ')', ',', ';', ' ', '\t', '\r', '}]', ', ', '"}', '\\"}', ')]};']) for (const second of [`${S}"${NL}`, `x${NL}${S}"${NL}`, `${S}'${NL}`, `${S}\\"${NL}`])
    add('194-ruleJtail-J2', [`${head}${tail}${NL}`, ...lines(second)]);
  for (const o of [`password='a`, `--password=''a'`, `token="a`, `-p 'a`, `--password 'a`]) for (const last of [`${RB}x\\""}`, `x'"`, `{"a":"b"}`, `--password='z'"`])
  { add('194-ruleJexcl', [`${o}${NL}${S}${NL}${last}${NL}`]); add('194-ruleJexcl', [`${o}${NL}`, `${S}${NL}`, `${last}${NL}`]); }
  for (const inner of [`token='${S}'`, `--password='${S}'`, `password="${S}"`, `--token "${S}"`, `password=\\"${S}\\"`])
    for (const wrap of [(x: string) => `echo "${x}"`, (x: string) => `{"cmd":"x ${x}"}`, (x: string) => `sh -c '${x}'`, (x: string) => `echo '"' ${x}`]) for (const after of [NL, `${NL}${S}${NL}`, ` && echo ${S}${NL}`]) add('F7-outer', wrap(inner) + after);

  // ---- #213 (i): M1 quote pairing shift, exhaustive (min1.mts) + mirror forms ----
  {
    const P = [`password='a\\`, `password="a\\`, `token: 'x\\`, `--password='a\\`, `echo x password='a\\`, `'a\\`, `password=\\"a\\`, `--password "a\\`, `token="x\\`];
    const BRK = [NL, LS, PS, '\r', '\r\n'];
    const L2 = [`'`, `x'`, `--password=''a'`, `--password='a`, `token='b'`, `--password ''a'`, `password="b"'`, `"`, `x"`, `a'b'c'`, `--password=""a"`, `--password ""a"`, `password='b'"`, `token="b"`];
    const L3 = [`${S}`, `${S}'`, `${S}"`, `${S} ok`];
    for (const p of P) for (const b of BRK) for (const l2 of L2) for (const l3 of L3) for (const end of ['', NL]) {
      const T = p + b + l2 + NL + l3 + end; add('213-i-M1shift', [T]);
    }
    for (const T of [`password='a\\${NL}--password=''a'${NL}${S}'${NL}`, `password="a\\${NL}--password=""a"${NL}${S}"${NL}`, `password='a\\${NL}password="b"'${NL}${S}'`, `password="a\\${NL}password='b'"${NL}${S}"`])
      { add('213-i-min', [T]); add('213-i-min', lines(T)); add('213-i-min', [...T]); }
  }
  // ---- #213 (ii): M2+M4 collection (source values reused in another text, checked in compare) ----
  for (const head of [`--password=""'`, `--password ''`, `--password=''`, `--token ""'`, `--password="a"'`, `--api_key ''`]) for (const val of [S, `${S}x`, `a${S}`]) for (const end of [`${NL}more${NL}`, `'${NL}more${NL}`, `${NL}--token=${S}q${NL}`, ''])
    add('213-ii-M2M4', [head + val + end]);
  // G1 / B-7
  for (const T of [`password='a'"${NL}${S}${NL}`, `echo "token='abc'"${NL}${S}${NL}`, `token='abc'"${NL}${S}${NL}`])
    { add('213-G1-B7', [T]); add('213-G1-B7', lines(T)); }

  // ---- #231: -p forms ----
  for (const cmd of ['sshpass -p', 'mysql -p', 'mysql -u root -p', 'psql -p', 'mkdir -p', 'docker run -p']) for (const form of [` '${S}'`, ` "${S}"`, `'${S}'`, `"${S}"`, `${S}`, ` ${S}`, ` '${S}`, ` "${S}`, `'${S}`]) for (const after of [' ssh h' + NL, NL, ''])
    add('231-p', [cmd + form + after]);
  // ---- #234: Authorization: Bearer then a line end, value on the next line ----
  for (const head of ['Authorization: Bearer ', 'Authorization: Bearer', 'curl -H "Authorization: Bearer ', `-H 'Authorization: Bearer `, 'authorization: bearer ']) for (const n of [0, 100, 4000, 10500, 21000]) for (const brk of [NL, '\r\n']) {
    const T = head + brk + v(n) + S + ` end${NL}`;
    add('234-bearer-nl', [T]); add('234-bearer-nl', chunk(T, 4096)); if (n <= 100) add('234-bearer-nl', lines(T));
  }
  // ---- #232: --user=" then a line end (KU), seed 756762337 curl shapes ----
  for (const head of ['curl --user="', 'curl -u "', 'curl --user "', 'curl -u"', `curl --user='`, `--user=\\"`]) for (const mid of ['', 'ab', 'ab\r', '\r']) for (const tail of [`${S}"${NL}`, `r:${S}+d"${NL}`, `ab:${S}${NL}`, `r:${S}:v\\"${NL}`])
  { const T = head + mid + NL + tail; add('232-user-nl', [T]); add('232-user-nl', lines(T)); }
  for (const T of [`--user="3vlnme--8eu\r${NL}r:${S}+d14#"`, `--user="ab\r${NL}r:${S}+d"${NL}`, `--user=\\"ab\r${NL}r:${S}:v\\"${NL}`, `--user="ab${NL}r:${S}+d"${NL}`, `--user="\r${NL}abr:${S}+d"${NL}`, `" \\"-u${NL}${S};`, `curl -u${NL}ab:${S}${NL}`])
  { add('232-seed756762337', [T]); add('232-seed756762337', lines(T)); add('232-seed756762337', [...T]); }

  // ---- table K (#215): forced cut at 10,001 characters ----
  const fk = (n: number) => FAKE.repeat(n);
  const SHAPES = [`sk-${S}${fk(2)}`, `ghp_${S}${fk(2)}`, `github_pat_${S}${fk(4)}`, `xoxb-${S}-${fk(2)}`, `xapp-${S}-${fk(2)}`, `hf_${S}${fk(4)}`, `AIza${S}${fk(6)}`, j('AK', 'IA', 'ZQ24ZQ', 'ABCDEFGHIJ'),
    `eyJ${S}${fk(2)}.eyJ${fk(2)}.${fk(2)}`, `password=${S}${fk(2)}`, `password="${S}${fk(2)}`, `token: ${S}${fk(2)}`, `--password ${S}${fk(2)}`, `Bearer ${S}${fk(2)}`, `https://h/?token=${S}${fk(2)}`, `https://alice:${S}${fk(2)}@host`, `Authorization: Bearer ${S}${fk(2)}`, `glpat-${S}${fk(4)}`];
  for (const shape of SHAPES) for (let k = 1; k < Math.min(shape.length, 40); k++) {
    const first = 'x'.repeat(10000 - k) + ' ' + shape.slice(0, k);
    add('tableK', [first, shape.slice(k) + ` end${NL}`]);
  }

  // ---- #194 v16-2 D (bsenum, 3,120) ----
  const vv = v(10010);
  {
    const HEADS = [`--password=''`, `--password='a'`, `password=''`, `password=""`, `token="a"`, `--password='`, `password="`, `password=\\"`, `token='a'"`, `echo "token='a'`];
    const MIDS = [`\\'`, `\\\\'`, `\\\\\\'`, `\\"`, `\\\\"`, `\\\\\\"`, `\\'v`, `v\\'`, `\\'\\'`, `\\'"`, `\\"'`, `\\`, `\\\\`];
    const TAILS = [` ${S} end'${NL}`, ` ${S} end"${NL}`, `${S}'${NL}`, `${S}"${NL}`, ` ${S}\\"${NL}`, `${S}${NL}`];
    for (const h of HEADS) for (const m of MIDS) for (const t of TAILS) for (const nl of ['', NL]) for (const atEnd of [true, false]) {
      const body = atEnd ? h + vv + m : h + v(5000) + m + v(5010);
      add('194-v16-2-D', [body + nl, t, `after${NL}`]);
    }
  }
  // ---- #194 v16-3 fam A / C / E, FS6p ----
  {
    const HEADS = [`--password=''`, `--password='a'`, `--password=""`, `--password="a"`, `password='a'`, `token=''`, `--token='a'b`];
    const MIDS: string[] = []; for (let b = 0; b <= 5; b++) for (const qq of [`'`, `"`]) MIDS.push('\\'.repeat(b) + qq);
    const TAILS: string[] = []; for (let b = 0; b <= 3; b++) for (const qq of [`'`, `"`]) TAILS.push('\\'.repeat(b) + qq + ` ${S} end${NL}`);
    TAILS.push(` ${S}${NL}`, `\r${NL} ${S}'${NL}`);
    for (const h of HEADS) for (const m of MIDS) for (const t of TAILS) for (const nl of ['', NL]) for (const atEnd of [true, false]) {
      const body = atEnd ? h + vv + m : h + v(5000) + m + v(5010);
      add('194-v16-3-A', [body + nl, t, `after${NL}`]);
    }
    const OH = [`password="a`, `token=\\"a`, `--password='a`, `password='a`, `token="a`];
    const KEYS2 = [' token=', ' -u ', ' https://u:', ' password=', `${NL}--user="`, ` --password='`];
    const T8 = [`@${S}${NL}`, `:${S}${NL}`, `:${S}"${NL}`, `"${S}${NL}`, `'${S}${NL}`, `${NL}${S}${NL}`, `\\"${S}${NL}`, `b:${S}"${NL}`];
    for (const h of OH) for (const k of KEYS2) for (const t of T8) for (const nl of ['', NL])
      add('194-v16-3-C', [h + v(5000) + k + v(5010) + nl, t, `after ${S}${NL}`]);
    add('194-FS6p', [`token=\\"a${v(5000)} -u ${v(5010)}`, `:${S}\\"${NL}`, `after${NL}`]);
    add('194-FS6p', [`token=\\"a${v(5000)} -u ${v(5010)}`, `b:${S}"${NL}`, `after${NL}`]);
    add('194-FS6p', [`password="a${v(5000)}${NL}--user="${v(5010)}`, `:${S}${NL}`, `after ${S}${NL}`]);
    const DH = [`request body {"cmd":"login password=\\"a`, `request body {"cmd":"login token=\\"a`, `{"cmd":"x --password='a`, `request body {"cmd":"login password=\\"a\\""}`];
    const JL = [`{"x":"it\\'s"}`, `\\\\\\\\`, `a\\"b`, `\\"}`, `"}`, `'`];
    const ET = [`${S}"${NL}`, `${S}\\"${NL}`, `${S}'${NL}`, `${S}${NL}`, `x ${S} y${NL}`, `password=${S}${NL}`];
    for (const h of DH) for (const jl of JL) for (const t of ET) {
      const T = h + NL + (jl + ' ' + q(40) + NL).repeat(105) + t;
      add('194-v16-3-E', chunk(T, 4096)); add('194-v16-3-E', lines(T));
    }
  }
  // ---- random (rnd1.mts tokens, two seeds) ----
  for (const [seed0, n] of [[20261128, 20000], [20261129, 20000]] as const) {
    const TOK = ['password=', '--password=', '--password ', 'token: ', '-p ', 'Authorization: Bearer ', `"`, `'`, `\\"`, `\\`, `\n`, `\n`, `\u2028`, `\r\n`, 'a', 'b c', ' ', '}', '"}', 'echo ', '{"cmd":"', '=', S, '--user="', "''", '""', 'https://u:', '@h'];
    const rnd = lcg(seed0).unit;
    const ntok = seed0 === 20261128 ? 23 : TOK.length;
    for (let i = 0; i < n; i++) {
      const k = 3 + Math.floor(rnd() * 8); const parts: string[] = [];
      for (let x = 0; x < k; x++) parts.push(TOK[Math.floor(rnd() * ntok)]!);
      if (!parts.includes(S)) parts.splice(1 + Math.floor(rnd() * k), 0, S);
      const T = parts.join('');
      add(`random-${seed0}`, rnd() < 0.5 ? [T] : lines(T));
    }
  }
  return out;
}

export function chunk(t: string, n: number): string[] { const o: string[] = []; for (let i = 0; i < t.length; i += n) o.push(t.slice(i, i + n)); return o; }
