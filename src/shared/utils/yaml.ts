/**
 * Single gate for every YAML parse in takt (#286).
 *
 * The `yaml` package embeds source text in `YAMLError.message` while the error is built, so
 * `prettyErrors: false` alone is not enough to keep a key, a tag name or a value out of a
 * public diagnostic. This module never reads `message`: it converts the closed `code` set and
 * the `pos` offsets into a static English summary, and it turns off every `log.warn` path with
 * `logLevel: 'error'` while collecting warnings in `doc.warnings` for the caller to format.
 */

import { LineCounter, parseDocument } from 'yaml';
import type { Document, YAMLError } from 'yaml';
import { diagnosticLoggingSuppressed } from './diagnostic-context.js';

export interface YamlDiagnosticPosition {
  /** 1-based line number. */
  readonly line: number;
  /** 1-based column number. */
  readonly column: number;
}

export type YamlDiagnosticSeverity = 'error' | 'warning';

/** The closed `ErrorCode` set of yaml@2.9.1 (`errors.d.ts`). */
export type YamlErrorCode =
  | 'ALIAS_PROPS' | 'BAD_ALIAS' | 'BAD_COLLECTION_TYPE' | 'BAD_DIRECTIVE'
  | 'BAD_DQ_ESCAPE' | 'BAD_INDENT' | 'BAD_PROP_ORDER' | 'BAD_SCALAR_START'
  | 'BLOCK_AS_IMPLICIT_KEY' | 'BLOCK_IN_FLOW' | 'DUPLICATE_KEY' | 'IMPOSSIBLE'
  | 'KEY_OVER_1024_CHARS' | 'MISSING_CHAR' | 'MULTILINE_IMPLICIT_KEY'
  | 'MULTIPLE_ANCHORS' | 'MULTIPLE_DOCS' | 'MULTIPLE_TAGS' | 'NON_STRING_KEY'
  | 'RESOURCE_EXHAUSTION' | 'TAB_AS_INDENT' | 'TAG_RESOLVE_FAILED'
  | 'UNEXPECTED_TOKEN';

/** The only exception names a `doc.toJS()` failure may surface. */
export type YamlRuntimeErrorCode =
  | 'ReferenceError' | 'RangeError' | 'TypeError' | 'SyntaxError' | 'Error';

export type YamlDiagnosticCode = YamlErrorCode | 'YAML_ERROR' | YamlRuntimeErrorCode;

export interface YamlDiagnostic {
  readonly severity: YamlDiagnosticSeverity;
  readonly code: YamlDiagnosticCode;
  readonly position?: YamlDiagnosticPosition;
  /** A fixed English summary looked up by `code`; never built from input text. */
  readonly summary: string;
}

const YAML_ERROR_SUMMARIES: Record<YamlErrorCode, string> = {
  ALIAS_PROPS: 'alias node cannot have properties',
  BAD_ALIAS: 'invalid YAML alias or anchor',
  BAD_COLLECTION_TYPE: 'invalid YAML collection type',
  BAD_DIRECTIVE: 'invalid YAML directive',
  BAD_DQ_ESCAPE: 'invalid double-quoted escape sequence',
  BAD_INDENT: 'invalid indentation',
  BAD_PROP_ORDER: 'invalid anchor or tag order',
  BAD_SCALAR_START: 'invalid scalar start character',
  BLOCK_AS_IMPLICIT_KEY: 'block collection cannot be an implicit key',
  BLOCK_IN_FLOW: 'block collection inside flow collection',
  DUPLICATE_KEY: 'duplicate mapping key',
  IMPOSSIBLE: 'unexpected YAML parser state',
  KEY_OVER_1024_CHARS: 'implicit key exceeds 1024 characters',
  MISSING_CHAR: 'missing required YAML syntax token',
  MULTILINE_IMPLICIT_KEY: 'implicit key must stay on one line',
  MULTIPLE_ANCHORS: 'multiple anchors on one node',
  MULTIPLE_DOCS: 'multiple YAML documents are not supported',
  MULTIPLE_TAGS: 'multiple tags on one node',
  NON_STRING_KEY: 'mapping key must be a string',
  RESOURCE_EXHAUSTION: 'YAML nesting or resource limit exceeded',
  TAB_AS_INDENT: 'tabs cannot be used for indentation',
  TAG_RESOLVE_FAILED: 'unresolved YAML tag',
  UNEXPECTED_TOKEN: 'unexpected YAML token',
};

const FALLBACK_YAML_ERROR_SUMMARY = 'YAML syntax error';
const RUNTIME_ERROR_SUMMARY = 'YAML value conversion failed';
const RUNTIME_ERROR_NAMES: ReadonlySet<string> = new Set<YamlRuntimeErrorCode>([
  'ReferenceError', 'RangeError', 'TypeError', 'SyntaxError', 'Error',
]);

export type YamlWarningPolicy = 'emit' | 'suppress' | 'error';

export interface ParseYamlOptions {
  /**
   * Prefix for a thrown diagnostic (for example `Invalid runtime file "<path>"`). The caller
   * owns this text, so it must never carry YAML source content.
   */
  readonly errorPrefix?: string;
  /** How to treat collected warnings. Defaults to `'emit'` (safe diagnostics only). */
  readonly warningPolicy?: YamlWarningPolicy;
  /** Replaces the default `process.emitWarning` output. Receives converted diagnostics only. */
  readonly onWarning?: (diagnostic: YamlDiagnostic) => void;
  /** `maxAliasCount` passed to `doc.toJS()`. */
  readonly maxAliasCount?: number;
}

export interface ParseYamlResult {
  readonly value: unknown;
  readonly warnings: readonly YamlDiagnostic[];
}

/**
 * Thrown for every YAML failure. `cause` stays `undefined` so no raw `YAMLError` (whose
 * `message` holds source text) can be reached from the error chain.
 */
export class YamlDiagnosticError extends Error {
  override readonly name = 'YamlDiagnosticError';
  readonly diagnostic: YamlDiagnostic;
  readonly diagnostics: readonly YamlDiagnostic[];

  constructor(
    diagnostic: YamlDiagnostic,
    diagnostics: readonly YamlDiagnostic[] = [diagnostic],
    errorPrefix?: string,
  ) {
    super(formatYamlDiagnostic(diagnostic, errorPrefix));
    this.diagnostic = diagnostic;
    this.diagnostics = diagnostics;
  }
}

/**
 * A parsed document without the raw `Document`. Its `errors` and `warnings` are converted, so
 * a caller cannot read `document.errors[0].message` and leak the source line. Only the AST
 * operations a caller needs for a minimal rewrite are exposed.
 */
export interface SafeYamlDocument {
  readonly errors: readonly YamlDiagnostic[];
  readonly warnings: readonly YamlDiagnostic[];
  toJS(options?: { readonly maxAliasCount?: number }): unknown;
  getIn(path: readonly (string | number)[] | null, keepScalar?: boolean): unknown;
  deleteIn(path: readonly (string | number)[]): void;
  toString(): string;
}

function normalizeErrorCode(code: unknown): YamlErrorCode | 'YAML_ERROR' {
  if (typeof code === 'string' && Object.hasOwn(YAML_ERROR_SUMMARIES, code)) {
    return code as YamlErrorCode;
  }
  return 'YAML_ERROR';
}

function summaryOf(code: YamlDiagnosticCode): string {
  if (typeof code === 'string' && Object.hasOwn(YAML_ERROR_SUMMARIES, code)) {
    return YAML_ERROR_SUMMARIES[code as YamlErrorCode];
  }
  if (RUNTIME_ERROR_NAMES.has(code)) return RUNTIME_ERROR_SUMMARY;
  return FALLBACK_YAML_ERROR_SUMMARY;
}

function positionOf(pos: unknown, lineCounter: LineCounter): YamlDiagnosticPosition | undefined {
  if (!Array.isArray(pos) || typeof pos[0] !== 'number' || pos[0] < 0) return undefined;
  try {
    const linePos = lineCounter.linePos(pos[0]);
    if (!Number.isInteger(linePos.line) || linePos.line < 1
      || !Number.isInteger(linePos.col) || linePos.col < 1) {
      return undefined;
    }
    return { line: linePos.line, column: linePos.col };
  } catch {
    return undefined;
  }
}

function toYamlDiagnostic(
  entry: YAMLError,
  severity: YamlDiagnosticSeverity,
  lineCounter: LineCounter,
): YamlDiagnostic {
  const code = normalizeErrorCode(entry.code);
  const position = positionOf(entry.pos, lineCounter);
  const diagnostic: YamlDiagnostic = {
    severity,
    code,
    summary: summaryOf(code),
    ...(position === undefined ? {} : { position }),
  };
  return diagnostic;
}

/** The single formatter for both errors and warnings. */
export function formatYamlDiagnostic(diagnostic: YamlDiagnostic, prefix?: string): string {
  const body = diagnostic.position === undefined
    ? `${diagnostic.code} (${diagnostic.summary})`
    : `${diagnostic.code} at line ${diagnostic.position.line}, column ${diagnostic.position.column} (${diagnostic.summary})`;
  return prefix === undefined ? body : `${prefix}: ${body}`;
}

function toRuntimeYamlDiagnostic(error: unknown): YamlDiagnostic {
  let name: YamlRuntimeErrorCode = 'Error';
  if (typeof error === 'object' && error !== null) {
    try {
      const candidate = (error as { readonly name?: unknown }).name;
      if (typeof candidate === 'string' && RUNTIME_ERROR_NAMES.has(candidate)) {
        name = candidate as YamlRuntimeErrorCode;
      }
    } catch {
      name = 'Error';
    }
  }
  return { severity: 'error', code: name, summary: RUNTIME_ERROR_SUMMARY };
}

function handleWarnings(
  warnings: readonly YamlDiagnostic[],
  options: ParseYamlOptions | undefined,
  errorPrefix: string | undefined,
): void {
  if (warnings.length === 0) return;
  const policy = options?.warningPolicy ?? 'emit';
  if (policy === 'error') {
    throw new YamlDiagnosticError(warnings[0]!, warnings, errorPrefix);
  }
  if (policy === 'suppress') return;
  if (options?.onWarning !== undefined) {
    for (const warning of warnings) options.onWarning(warning);
    return;
  }
  if (diagnosticLoggingSuppressed()) return;
  for (const warning of warnings) {
    process.emitWarning(formatYamlDiagnostic(warning), {
      type: 'YAMLWarning',
      code: warning.code,
    });
  }
}

function convertToJs(
  document: Document,
  maxAliasCount: number | undefined,
  errorPrefix: string | undefined,
): unknown {
  try {
    return document.toJS(maxAliasCount === undefined ? undefined : { maxAliasCount });
  } catch (error) {
    const diagnostic = toRuntimeYamlDiagnostic(error);
    throw new YamlDiagnosticError(diagnostic, [diagnostic], errorPrefix);
  }
}

function parseWithLineCounter(source: string): { document: Document; lineCounter: LineCounter } {
  const lineCounter = new LineCounter();
  const document = parseDocument(source, {
    logLevel: 'error',
    prettyErrors: false,
    lineCounter,
  });
  return { document, lineCounter };
}

function convertErrors(document: Document, lineCounter: LineCounter): readonly YamlDiagnostic[] {
  return document.errors.map((error) => toYamlDiagnostic(error, 'error', lineCounter));
}

function convertWarnings(document: Document, lineCounter: LineCounter): readonly YamlDiagnostic[] {
  return document.warnings.map((warning) => toYamlDiagnostic(warning, 'warning', lineCounter));
}

/** Parse one YAML document into a plain JS value, or throw a sanitized {@link YamlDiagnosticError}. */
export function parseYaml(source: string, options?: ParseYamlOptions): unknown {
  const { document, lineCounter } = parseWithLineCounter(source);
  const errors = convertErrors(document, lineCounter);
  if (errors.length > 0) {
    throw new YamlDiagnosticError(errors[0]!, errors, options?.errorPrefix);
  }
  handleWarnings(convertWarnings(document, lineCounter), options, options?.errorPrefix);
  return convertToJs(document, options?.maxAliasCount, options?.errorPrefix);
}

/**
 * Parse one YAML document and return the value with its converted warnings. The default
 * warning policy is `'suppress'` so a caller that reports warnings itself does not double them.
 */
export function parseYamlWithDiagnostics(
  source: string,
  options?: ParseYamlOptions,
): ParseYamlResult {
  const { document, lineCounter } = parseWithLineCounter(source);
  const errors = convertErrors(document, lineCounter);
  if (errors.length > 0) {
    throw new YamlDiagnosticError(errors[0]!, errors, options?.errorPrefix);
  }
  const warnings = convertWarnings(document, lineCounter);
  handleWarnings(
    warnings,
    { ...options, warningPolicy: options?.warningPolicy ?? 'suppress' },
    options?.errorPrefix,
  );
  return {
    value: convertToJs(document, options?.maxAliasCount, options?.errorPrefix),
    warnings,
  };
}

/**
 * Parse one YAML document and keep the AST for a minimal rewrite. The raw `Document` is not
 * exposed, so `.errors[].message` / `.warnings[].message` cannot be read outside the gate.
 */
export function parseYamlDocument(
  source: string,
  options?: Pick<ParseYamlOptions, 'errorPrefix' | 'warningPolicy' | 'onWarning'>,
): SafeYamlDocument {
  const { document, lineCounter } = parseWithLineCounter(source);
  const errors = convertErrors(document, lineCounter);
  const warnings = convertWarnings(document, lineCounter);
  handleWarnings(warnings, options, options?.errorPrefix);
  return {
    errors,
    warnings,
    toJS(jsOptions?: { readonly maxAliasCount?: number }): unknown {
      return convertToJs(document, jsOptions?.maxAliasCount, options?.errorPrefix);
    },
    getIn(path: readonly (string | number)[] | null, keepScalar?: boolean): unknown {
      return document.getIn(path, keepScalar);
    },
    deleteIn(path: readonly (string | number)[]): void {
      document.deleteIn(path);
    },
    toString(): string {
      try {
        return document.toString();
      } catch (error) {
        const diagnostic = toRuntimeYamlDiagnostic(error);
        throw new YamlDiagnosticError(diagnostic, [diagnostic], options?.errorPrefix);
      }
    },
  };
}
