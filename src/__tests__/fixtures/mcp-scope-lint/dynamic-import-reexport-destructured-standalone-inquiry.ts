// 負例: 再 export 元を動的に import し、分割代入で RawInquiryStore を取得して呼ぶ。
import type { InquiryOwner } from '../../../infra/goals/standalone-inquiries.js';

export async function listAll(globalConfigDirectory: string, owner: InquiryOwner): Promise<number> {
  const { RawInquiryStore } = await import('./reexport-standalone-inquiry-source.js');
  return (await new RawInquiryStore(globalConfigDirectory, owner).list()).length;
}
