// 負例: 別名の再 export を名前空間 import で読み、StandaloneInquiryStore を呼ぶ。
import type { InquiryOwner } from '../../../infra/goals/standalone-inquiries.js';
import * as raw from './reexport-standalone-inquiry-source.js';

export async function listAll(globalConfigDirectory: string, owner: InquiryOwner): Promise<number> {
  return (await new raw.RawInquiryStore(globalConfigDirectory, owner).list()).length;
}
