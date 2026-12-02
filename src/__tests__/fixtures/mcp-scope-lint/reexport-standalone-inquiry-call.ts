// 負例: 別名の再 export を経て、StandaloneInquiryStore を呼ぶ。
import type { InquiryOwner } from '../../../infra/goals/standalone-inquiries.js';
import { RawInquiryStore } from './reexport-standalone-inquiry-source.js';

export async function listAll(globalConfigDirectory: string, owner: InquiryOwner): Promise<number> {
  return (await new RawInquiryStore(globalConfigDirectory, owner).list()).length;
}
