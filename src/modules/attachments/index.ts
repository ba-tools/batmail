// The attachments module's public surface: other modules import only from here.
export { RISK_REASONS, SEVERE_RISKS, assessAttachmentRisk, nameRisks } from "./domain/attachment-risk";
export type { RiskReason } from "./domain/attachment-risk";
export { createConfiguredAttachmentScanner, detectContentType } from "./infrastructure/attachment-security";
export type { AttachmentScanner } from "./infrastructure/attachment-security";
