import type { RequestContext } from "@/platform/context";
import { getWebEnvironment } from "@/platform/config/web-environment";
import type { OnboardingUpdate, OnboardingView } from "../domain/onboarding";
import { finishWithFirstMailbox, readOnboardingView, updateOnboardingProgress } from "../infrastructure/onboarding-repository";

/** Providers reach the install only when `init` gave it a webhook address. */
function hasPublicAddress() {
  return Boolean(getWebEnvironment().webhookBaseUrl);
}

/** The guided setup as the owner sees it now. */
export function loadOnboarding(ctx: RequestContext): Promise<OnboardingView> {
  return readOnboardingView(ctx, { publicAddress: hasPublicAddress() });
}

/** One change to the guided setup: a step, a choice, finish later or done. */
export function changeOnboarding(ctx: RequestContext, update: OnboardingUpdate): Promise<OnboardingView> {
  return updateOnboardingProgress(ctx, { update, publicAddress: hasPublicAddress() });
}

/** After a mailbox is made: the install's first one finishes the setup. */
export function mailboxCreated(ctx: RequestContext): Promise<void> {
  return finishWithFirstMailbox(ctx);
}
