// 負例: export * as raw で再 export された名前空間を名前付き import し、StandaloneInquiryStore を呼ぶ。
import type { InquiryOwner } from '../../../infra/goals/standalone-inquiries.js';
import { raw } from './reexport-namespace-export-standalone-inquiry-source.js';

export async function listAll(globalConfigDirectory: string, owner: InquiryOwner): Promise<number> {
  return (await new raw.StandaloneInquiryStore(globalConfigDirectory, owner).list()).length;
}
