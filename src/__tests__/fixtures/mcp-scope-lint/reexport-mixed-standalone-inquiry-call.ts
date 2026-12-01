// 負例: 台帳と混在する再 export から、StandaloneInquiryStore だけを呼ぶ。
import type { InquiryOwner } from '../../../infra/goals/standalone-inquiries.js';
import { RawInquiryStore } from './reexport-mixed-ledger-and-standalone-source.js';

export async function listAll(globalConfigDirectory: string, owner: InquiryOwner): Promise<number> {
  return (await new RawInquiryStore(globalConfigDirectory, owner).list()).length;
}
