// The spam module's public surface: other modules import only from here.
export { reputationKeys } from "./domain/spam-score";
export type { MessageAssessment } from "./domain/spam-score";
export { assessInboundEmail, classifyDeliveries } from "./infrastructure/spam-classifier";
export type { ClassifiedDelivery } from "./infrastructure/spam-classifier";
