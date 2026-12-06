// One labelled set of variants per issue, so the report can say which issues change.
const j = (...p: string[]) => p.join('');
const S = j('Zq', '24', 'Zq');
const L = j('Zq', '01', 'Zq');
const T = j('Zq', '31', 'Zq');
const fake = (n: number) => 'fake'.repeat(Math.ceil(n / 4)).slice(0, n);
const q = (n: number) => 'q'.repeat(n);
const NL = '\n';
const lines = (t: string) => t.split(/(?<=\n)/);
const chunk = (t: string, n: number) => {
  const w: string[] = [];
  for (let k = 0; k < t.length; k += n) w.push(t.slice(k, k + n));
  return w;
};

export type IssueCase = { id: string; issue: string; writes: string[]; secrets: string[] };

export function issueCases(): IssueCase[] {
  const out: IssueCase[] = [];
  const add = (issue: string, id: string, writes: string[] | string) =>
    out.push({ id: `${issue}:${id}`, issue, writes: typeof writes === 'string' ? [writes] : writes, secrets: [S] });

  // #212 scheme prefix / hostless
  for (const head of ['_https://u:@@', '1https://u:@@', 'x_https://u:@@', 'https://u:@@'])
    add('#212', `scheme ${head}`, [`${head}${S}@host${NL}`]);
  add('#212', 'hostless', [`https://u:@@${S}@${NL}`]);
  add('#212', 'hostless lines', lines(`https://u:@@${S}@${NL}`));

  // #213 open quote / glued quote / escape + line end
  add('#213', 'issue shortened', [`--password=''a'${NL}${q(9984)}${NL}`, `${S}${NL}`]);
  add('#213', 'B-5', [`--password=''a'${NL}`, `${S}${NL}`]);
  add('#213', 'B-6', [`password='a${NL}`, `${S}${NL}`]);
  add('#213', 'B-7/G1', [`password='a'"${NL}`, `${S}${NL}`]);
  add('#213', 'A-4 glued', [`--password='a'"b${NL}`, `${S}"${NL}`]);
  add('#213', 'A-5 glued empty', [`--password='a'"${NL}`, `${S}${NL}`, `c"${NL}`]);
  add('#213', 'bs+NL quote shift', [`password='a\\${NL}--password=''a'${NL}${S}'${NL}`]);
  add('#213', 'bs+LS quote shift', [`password="a\\\u2028--password=""a"${NL}${S}"${NL}`]);
  add('#213', 'J-6 daemon next line', [`request body {"cmd":"login password=\\"a\\""}${NL}`, `${S}${NL}`]);
  add('#213', 'option open space', [`--password 'a${NL}`, `${S}${NL}`]);
  add('#213', 'json open', [`{"password":"a${NL}`, `${S}${NL}`]);

  // #214 recurrence
  add('#214', 'url echo', [`https://u:${S}@host echo ${S}`]);
  add('#214', 'assign echo', [`password=${S} echo ${S}`]);
  add('#214', 'echo before', [`echo ${S} password=${S}`]);
  add('#214', 'two lines', [`password=${S}${NL}`, `echo ${S}${NL}`]);
  add('#214', 'prefix echo', [`password=${S} echo Zq24`]);
  add('#214', 'bearer repeat', [`Authorization: Bearer one-${S} and one-${S}`]);

  // #218 / #219 userinfo shapes
  add('#218', 'mid @', [`https://u:${L}@${S}@host`]);
  add('#218', 'mid ;', [`https://u:${L}@a;${S}@host`]);
  add('#218', 'mid ,', [`https://u:${L}@a,${S}@host`]);
  add('#219', 'at run start', [`https://u:@@${S}@host`]);
  add('#219', 'empty user redis', [`redis://:${S}@host`]);
  add('#219', 'empty user https', [`https://:${S}@host`]);

  // #231 -p
  for (const t of [`sshpass -p '${S}' ssh h`, `sshpass -p "${S}" ssh h`, `mysql -p'${S}' db`, `mysql -p"${S}" db`, `mysql -p${S} db`, `sshpass -p ${S} ssh h`, `mysql -u root -p${S} -h db`, `tool -p ${S}`])
    add('#231', t.replace(S, '<S>'), [t + NL]);

  // #232 --user=" / -u "
  for (const head of ['curl --user="', 'curl -u "', 'curl --user "', 'curl -u"', 'curl --user=\'', '--user=\\"'])
    add('#232', `head ${head}`, [`${head}${NL}`, `ab:${S}"${NL}`]);
  add('#232', 'seed crlf', [`--user="3vlnme--8eu\r${NL}r:${S}+d14#"`]);
  add('#232', 'seed cr', [`--user="ab\r${NL}r:${S}+d"${NL}`]);
  add('#232', 'seed esc', [`--user=\\"ab\r${NL}r:${S}:v\\"${NL}`]);

  // #233 long open quote, many short lines
  add('#233', '1500 lines open quote', [(`password="a${NL}` + `it's x${NL}`.repeat(1500))]);

  // #234 Authorization: Bearer then a line end
  for (const n of [0, 100, 4000, 10500, 21000]) {
    const t = `Authorization: Bearer ${NL}${'v'.repeat(n)}${S} end${NL}`;
    add('#234', `n=${n} one`, [t]);
    add('#234', `n=${n} 4k`, chunk(t, 4096));
    if (n <= 100) add('#234', `n=${n} lines`, lines(t));
  }
  add('#234', 'short lines', [`Authorization: Bearer ${NL}`, `${S}${fake(8)}${NL}`]);

  // #215 table K is measured by a sweep, not by single cases; keep one witness per shape.
  const K: [string, string][] = [
    ['sk', `sk-${S}${fake(8)}`], ['ghp', `ghp_${S}${fake(8)}`], ['github_pat', `github_pat_${S}${fake(16)}`],
    ['xoxb', `xoxb-${S}-${fake(8)}`], ['xapp', `xapp-${S}-${fake(8)}`], ['hf', `hf_${S}${fake(16)}`],
    ['AIza', `AIza${S}${fake(24)}`], ['jwt', `eyJ${S}${fake(8)}.eyJ${fake(8)}.${fake(8)}`],
    ['password=', `password=${S}${fake(8)}`], ['password="', `password="${S}${fake(8)}"`], ['token: ', `token: ${S}${fake(8)}`],
    ['--password ', `--password ${S}${fake(8)}`], ['Bearer ', `Bearer ${S}${fake(8)}`], ['?token=', `https://h/?token=${S}${fake(8)}`],
    ['userinfo', `https://alice:${S}${fake(8)}@host`], ['Authorization: Bearer ', `Authorization: Bearer ${S}${fake(8)}`], ['glpat', `glpat-${S}${fake(16)}`],
  ];
  for (const [name, shape] of K) add('#215', `K ${name} one`, [`${'x'.repeat(10000)} ${shape}${NL}`]);
  return out;
}

export { S as ISSUE_SECRET };
