// 台帳と単独質問の混在再 export。呼ぶ側の reexport-mixed-standalone-inquiry-call.ts だけに規則を適用する。
export { readWorkspace } from '../../../infra/config/global/workspaceRegistry.js';
export { StandaloneInquiryStore as RawInquiryStore } from '../../../infra/goals/standalone-inquiries.js';
