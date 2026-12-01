// 負例: 再 export 元を動的に import し、RawInquiryStore を呼ぶ。
import type { InquiryOwner } from '../../../infra/goals/standalone-inquiries.js';

export async function listAll(globalConfigDirectory: string, owner: InquiryOwner): Promise<number> {
  const mod = await import('./reexport-standalone-inquiry-source.js');
  return (await new mod.RawInquiryStore(globalConfigDirectory, owner).list()).length;
}
