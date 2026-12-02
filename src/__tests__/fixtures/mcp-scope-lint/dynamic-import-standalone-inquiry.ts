// 負例: StandaloneInquiryStore を動的に import する。
import type { InquiryOwner } from '../../../infra/goals/standalone-inquiries.js';

export async function listAll(globalConfigDirectory: string, owner: InquiryOwner): Promise<number> {
  const mod = await import('../../../infra/goals/standalone-inquiries.js');
  return (await new mod.StandaloneInquiryStore(globalConfigDirectory, owner).list()).length;
}
