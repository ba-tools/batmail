// The onboarding module's public surface: other modules import only from here.
export { changeOnboarding, loadOnboarding, mailboxCreated } from "./application/onboarding-service";
export {
  onboardingUpdateSchema,
  OnboardingRuleError,
  type OnboardingUpdate,
  type OnboardingView,
} from "./domain/onboarding";
export { OnboardingError } from "./infrastructure/onboarding-repository";
