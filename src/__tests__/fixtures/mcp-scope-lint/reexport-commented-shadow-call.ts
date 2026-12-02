// 負例: コメントアウトされた明示的再 export が export * を隠さないこと（文字列メンバー参照）。
import * as barrel from './reexport-commented-shadow-source.js';

export function readWorkflowViaCommentedBarrel(cwd: string) {
  return barrel['loadWorkflowByIdentifier']('default', cwd);
}
