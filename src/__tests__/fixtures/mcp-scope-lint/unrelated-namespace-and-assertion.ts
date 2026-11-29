// 正例: 対象外の module の名前空間の import と、承認でない型への型アサーションは診断しない。
import * as path from 'node:path';

export function repositoryName(value: unknown): string {
  return path.basename(value as string);
}
