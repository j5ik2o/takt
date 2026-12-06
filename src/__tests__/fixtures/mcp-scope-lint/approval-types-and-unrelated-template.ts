// 正例: 承認モジュールの型だけの再 export と型だけの名前空間、照合の口の名前付き import、
// 対象外の module のテンプレートリテラルの動的 import と、fs の読取りでない promises の使用は診断しない。
import type * as approvalTypes from '../../../features/mcp/scope/approval.js';
import { requireApproval } from '../../../features/mcp/scope/approval.js';
import { promises as fsp } from 'node:fs';

export type { Approved } from '../../../features/mcp/scope/approval.js';
export type LedgerKind = approvalTypes.Kind;

export async function inspect(target: unknown, path: string): Promise<string> {
  requireApproval(target, 'ledger', 'list');
  await fsp.mkdir(path, { recursive: true });
  const { basename } = await import(`node:path`);
  return basename(path);
}
