"use client";

import { useTranslations } from "next-intl";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { Progress } from "@/components/ui/progress";
import { BrandLogo, BrandMark } from "@/components/brand/logo";
import { AccountMenu } from "@/components/shell/account-menu";
import {
  furthestStep,
  ONBOARDING_STEPS,
  stepIndex,
  type OnboardingStep,
  type OnboardingView,
} from "@/modules/onboarding/domain/onboarding";

/**
 * The setup's top bar: the logo, the steps with a progress line under them,
 * and the account slot. Every step is named on a wide screen, only the
 * current one on a tablet; a phone says "Step 1 of 3" instead.
 */
export function SetupHeader({
  view,
  busy,
  account,
  onStep,
}: {
  /** Null until the setup's state is known, and once it is done: no steps then. */
  view: OnboardingView | null;
  busy: boolean;
  account?: React.ReactNode;
  onStep: (step: OnboardingStep) => void;
}) {
  const t = useTranslations("onboarding");
  const tApp = useTranslations("app");
  const position = view ? stepIndex(view.step) : 0;
  const place = t("stepOf", { current: position + 1, total: ONBOARDING_STEPS.length });

  return (
    <header className="relative z-20 shrink-0 bg-background pt-[env(safe-area-inset-top)]">
      <div className="flex h-[calc(var(--header-height)-env(safe-area-inset-top,0px))] items-center justify-between gap-3 px-4 md:grid md:grid-cols-[1fr_auto_1fr] md:px-6">
        <BrandMark className="size-8 xl:hidden" />
        <BrandLogo name={tApp("name")} className="hidden xl:inline-flex" />
        {view ? (
          <>
            <p className="flex min-w-0 flex-col items-center text-center md:hidden">
              <span className="text-xs text-muted-foreground">{place}</span>
              <span className="max-w-full truncate text-sm font-semibold">{t(`steps.${view.step}`)}</span>
            </p>
            <Steps view={view} busy={busy} onStep={onStep} />
          </>
        ) : (
          <span />
        )}
        <div className="flex shrink-0 items-center justify-self-end" data-slot="account-slot">
          {account ?? <AccountMenu />}
        </div>
      </div>
      {view ? (
        <Progress
          value={((position + 1) / ONBOARDING_STEPS.length) * 100}
          aria-label={place}
          className="h-0.5 rounded-none bg-border *:data-[slot=progress-indicator]:bg-brand"
        />
      ) : null}
    </header>
  );
}

function Steps({ view, busy, onStep }: { view: OnboardingView; busy: boolean; onStep: (step: OnboardingStep) => void }) {
  const t = useTranslations("onboarding");
  // Done steps open again, up to what the install allows yet.
  const furthest = Math.min(
    Math.max(stepIndex(view.step), ...view.completed.map(stepIndex)),
    stepIndex(furthestStep(view.facts.stage)),
  );
  return (
    <nav aria-label={t("stepsLabel")} className="hidden md:block">
      <ol className="flex items-center">
        {ONBOARDING_STEPS.map((step, position) => {
          const done = view.completed.includes(step);
          const current = step === view.step;
          const reachable = position <= furthest;
          return (
            <li key={step} className="flex items-center">
              {position > 0 ? <span aria-hidden="true" className="h-px w-3 bg-border-strong" /> : null}
              <button
                type="button"
                disabled={!reachable || busy}
                aria-current={current ? "step" : undefined}
                onClick={() => !current && onStep(step)}
                className={cn(
                  "flex h-11 items-center gap-2 rounded-full px-2 text-sm whitespace-nowrap",
                  "transition-colors duration-(--motion-fast) ease-(--ease-standard)",
                  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  current ? "font-semibold text-foreground" : "text-muted-foreground",
                  reachable && !current && "hover:text-foreground",
                  !reachable && "cursor-not-allowed",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex size-6 shrink-0 items-center justify-center rounded-full border border-border-strong text-xs font-semibold tabular-nums",
                    "transition-colors duration-(--motion-base) ease-(--ease-standard)",
                    current && "border-transparent bg-brand text-white dark:text-background",
                    done && !current && "border-transparent bg-success text-white dark:text-background",
                  )}
                >
                  {done && !current ? <Check className="size-3.5" /> : position + 1}
                </span>
                <span className={cn(!current && "sr-only xl:not-sr-only")}>{t(`steps.${step}`)}</span>
                {done ? <span className="sr-only">{`, ${t("stepDone")}`}</span> : null}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
