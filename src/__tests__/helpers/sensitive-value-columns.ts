/**
 * Operation sequences that fill the bounds of tracked values (docs/design/redaction-rewrite.md 9,
 * P10-cap and P9). Seven line forms, 1,100 or 2,100 lines, written per line or in 4 KiB pieces; the
 * `re-*` columns repeat an earlier value bare (`echo <value> done`) every seventh line.
 */
const NL = '\n';

export const marker = (id: number): string => ['Zq', String(id), 'Zq'].join('');

const LINE_FORMS = {
  kv: (id: number) => `password=${marker(id)}`,
  bearer: (id: number) => `Authorization: Bearer ${marker(id)}abcdefgh`,
  json: (id: number) => `{"token":"${marker(id)}","password":"${marker(id + 100_000)}"}`,
  cookie: (id: number) => `Cookie: sid=${marker(id)}; theme=${marker(id + 100_000)}`,
  colon: (id: number) => `token: ${marker(id)}`,
  url: (id: number) => `clone https://u:${marker(id)}@host/repo.git`,
} as const;

const SINGLE_FORMS = Object.keys(LINE_FORMS) as Array<keyof typeof LINE_FORMS>;
export const COLUMN_FORMS = [...SINGLE_FORMS, 'mix'] as const;
export type ColumnForm = (typeof COLUMN_FORMS)[number];

export function everyPiece(text: string, size: number): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size));
  return out;
}

export interface ValueColumn {
  readonly name: string;
  readonly writes: readonly string[];
}

export function valueColumn(form: ColumnForm, count: number, split: 'lines' | '4k', repeat: boolean): ValueColumn {
  const lines: string[] = [];
  for (let id = 0; id < count; id += 1) {
    const name = form === 'mix' ? SINGLE_FORMS[id % SINGLE_FORMS.length]! : form;
    lines.push(`${LINE_FORMS[name](id)}${NL}`);
    if (repeat && id % 7 === 6) lines.push(`echo ${marker(id - 3)} done${NL}`);
  }
  return {
    name: `${repeat ? 're-' : ''}${form} ${count} ${split}`,
    writes: split === 'lines' ? lines : everyPiece(lines.join(''), 4_096),
  };
}

export function valueColumns(): ValueColumn[] {
  return [false, true].flatMap((repeat) => COLUMN_FORMS.flatMap((form) => [1_100, 2_100].flatMap(
    (count) => (['lines', '4k'] as const).map((split) => valueColumn(form, count, split, repeat)),
  )));
}

/** A `source` only the current reading derives a value from: JSON inside a JSON string. */
export function derivedSource(id: number): { command: string } {
  return { command: `{"cmd":"deploy --token=\\"${marker(200_000 + id)}\\""}` };
}

/** P9 (READ-3): values over 16 KiB, and 1 to 16 KiB values that reach the byte limit first. */
export const LONG_VALUE_COLUMNS = [
  { chars: 4_000, count: 200 },
  { chars: 12_000, count: 150 },
  { chars: 20_000, count: 40 },
].map(({ chars, count }) => ({
  name: `${chars} chars x ${count}`,
  writes: Array.from({ length: count }, (_, id) => {
    const value = (offset: number) => `${marker(offset + id)}${'v'.repeat(chars)}`;
    return `{"token":"${value(0)}","password":"${value(100_000)}"}${NL}`;
  }),
}));
