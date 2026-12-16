// The deliverability module's public surface: other modules import only from here.
export { findSuppressed, listSuppressions, suppressFromOutcomes } from "./infrastructure/suppression";
export type { SuppressedRecipient } from "./infrastructure/suppression";
