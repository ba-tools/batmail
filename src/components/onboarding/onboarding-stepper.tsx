"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useOnboarding } from "@/components/onboarding/onboarding-context";
import { SetupFooter } from "@/components/onboarding/setup-footer";
import { SetupHeader } from "@/components/onboarding/setup-header";
import { useDomainWatch } from "@/components/onboarding/use-domain-watch";
import { ConnectStep } from "@/components/onboarding/steps/connect-step";
import { DomainStep } from "@/components/onboarding/steps/domain-step";
import { AddressStep } from "@/components/onboarding/steps/address-step";
import { MakeItYours } from "@/components/onboarding/make-it-yours";
import type { StepProps } from "@/components/onboarding/steps/step-frame";
import {
  nextStep,
  previousStep,
  setupRequired,
  type OnboardingStep,
  type OnboardingUpdate,
} from "@/modules/onboarding/domain/onboarding";

const STEP_COMPONENTS: Record<OnboardingStep, React.ComponentType<StepProps>> = {
  domain: DomainStep,
  connect: ConnectStep,
  address: AddressStep,
};

/**
 * The guided setup, in a layout of its own: the steps across the top, the
 * current step in the middle, and a footer that stays in view. No sidebar.
 * "Finish later" comes once the install has a domain with a provider and an
 * address. Until then it can't be set aside: it is what the mailbox page
 * shows. Once a mailbox is made the setup is done, and "Make it yours"
 * follows it, without the steps.
 */
export function OnboardingStepper({ version, account }: { version: string; account?: React.ReactNode }) {
  const t = useTranslations("onboarding");
  const { view, update, refresh } = useOnboarding();
  const router = useRouter();
  const pathname = usePathname();
  const [busy, setBusy] = useState(false);
  const done = view?.status === "done";

  // Opened by the mailbox page, it goes on at its own address: finishing it
  // would bring the mailbox up at once otherwise.
  useEffect(() => {
    if (pathname === "/") router.replace("/setup");
  }, [pathname, router]);

  async function save(change: OnboardingUpdate) {
    setBusy(true);
    const next = await update(change);
    setBusy(false);
    if (!next) toast.error(t("saveFailed"));
    return next;
  }

  return (
    <div data-slot="setup" data-testid="onboarding" className="flex h-dvh min-w-0 flex-1 flex-col bg-background">
      <SetupHeader view={done ? null : view} busy={busy} account={account} onStep={(step) => void save({ step })} />
      <main id="main-content" tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto outline-none">
        <div className="mx-auto flex min-h-full w-full max-w-3xl animate-area-in flex-col justify-center px-4 py-8 sm:px-6 md:py-10">
          {done ? (
            <MakeItYours />
          ) : view ? (
            <CurrentStep view={view} busy={busy} save={save} />
          ) : (
            <div className="flex flex-col gap-4" role="status" aria-label={t("landmark")}>
              <Skeleton className="h-8 w-56" />
              <Skeleton className="h-48" />
              <Button variant="outline" className="w-fit" onClick={() => void refresh()}>
                {t("retry")}
              </Button>
            </div>
          )}
        </div>
      </main>
      <SetupFooter version={version} />
    </div>
  );
}

/** The step the setup is on, with what it needs to move on or back. */
function CurrentStep({ view, busy, save }: Pick<StepProps, "view" | "busy" | "save">) {
  const t = useTranslations("onboarding");
  const router = useRouter();
  const pathname = usePathname();
  const watch = useDomainWatch(view.domainId);
  const heading = useRef<HTMLHeadingElement>(null);
  const current = view.step;
  const shownStep = useRef<OnboardingStep>(current);

  // A new step takes the focus to its heading, so a screen reader reads it.
  useEffect(() => {
    if (shownStep.current !== current) heading.current?.focus();
    shownStep.current = current;
  }, [current]);

  const before = previousStep(current);
  const required = setupRequired(view);
  const { stage } = view.facts;
  const Step = STEP_COMPONENTS[current];

  const goNext = async (change: Omit<OnboardingUpdate, "step" | "complete"> = {}) => {
    const following = nextStep(current);
    await save({ ...change, complete: current, ...(following ? { step: following } : { status: "done" }) });
  };
  const finishLater = async () => {
    if (!(await save({ status: "later" }))) return;
    toast.success(t("laterSaved"));
    if (pathname !== "/") router.push("/");
  };

  return (
    <section key={current} className="flex min-w-0 animate-pane-in flex-col gap-6" aria-labelledby="onboarding-heading">
      {/* The first two steps say it all themselves. */}
      {current === "address" && stage === "address" ? (
        <p className="text-center text-sm text-muted-foreground">{t("required.address")}</p>
      ) : null}
      {watch.verifiedName ? (
        <p role="status" className="rounded-xl border border-success/40 bg-success/5 px-3 py-2 text-sm text-success">
          {t("domain.verified", { domain: watch.verifiedName })}
        </p>
      ) : null}
      <Step
        view={view}
        busy={busy}
        headingRef={heading}
        watch={watch}
        save={save}
        onNext={goNext}
        onBack={before ? () => void save({ step: before }) : undefined}
        onFinishLater={required ? undefined : finishLater}
      />
    </section>
  );
}
