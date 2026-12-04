// 負例: StandaloneInquiryStore を直接 import する。
import { StandaloneInquiryStore, type InquiryOwner } from '../../../infra/goals/standalone-inquiries.js';

export async function listAll(globalConfigDirectory: string, owner: InquiryOwner): Promise<number> {
  return (await new StandaloneInquiryStore(globalConfigDirectory, owner).list()).length;
}
