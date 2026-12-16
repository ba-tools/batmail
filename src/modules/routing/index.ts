// The routing module's public surface: other modules import only from here.
export { forwardBlock, forwardChain, mayDeliver, planRouting } from "./domain/routing";
export type { Delivery, Forward, RoutingPlan } from "./domain/routing";
export { loadRoutingConfig } from "./infrastructure/routing-config";
