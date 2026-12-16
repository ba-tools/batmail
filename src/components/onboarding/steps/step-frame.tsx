"use client";

import type { RefObject } from "react";
import { useTranslations } from "next-intl";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { DomainWatch } from "@/components/onboarding/use-domain-watch";
import type { OnboardingUpdate, OnboardingView } from "@/modules/onboarding/domain/onboarding";

/** What the stepper hands every step. */
export type StepProps = {
  view: OnboardingView;
  busy: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
  watch: DomainWatch;
  save: (change: OnboardingUpdate) => Promise<OnboardingView | null>;
  /** Marks this step done, saving `change` with it, and opens the next; the last one finishes the setup. */
  onNext: (change?: Omit<OnboardingUpdate, "step" | "complete">) => Promise<void>;
  onBack?: () => void;
  /** Absent while the install can't be used without the setup. */
  onFinishLater?: () => Promise<void>;
};

/**
 * One step's frame: its heading and purpose, its content, then Back, Finish
 * later (when the setup may be set aside) and the step's own primary action.
 * The first step has no Back; its `note` takes that place.
 */
export function StepFrame({
  title,
  description,
  headingRef,
  busy,
  onBack,
  onFinishLater,
  primary,
  note,
  children,
}: {
  title: string;
  description: string;
  headingRef: StepProps["headingRef"];
  busy: boolean;
  onBack?: () => void;
  onFinishLater?: () => Promise<void>;
  /** The step's main action, usually Next: a click, or submitting the form with that id. */
  primary: { label: string; disabled?: boolean } & ({ onClick: () => void } | { form: string });
  /** A line beside the actions, such as another way to start. */
  note?: React.ReactNode;
  children: React.ReactNode;
}) {
  const t = useTranslations("onboarding");
  return (
    <>
      <header className="flex flex-col items-center gap-2 text-center">
        <h1 id="onboarding-heading" ref={headingRef} tabIndex={-1} className="text-display font-semibold outline-none">
          {title}
        </h1>
        <p className="max-w-2xl text-sm text-balance text-muted-foreground">{description}</p>
      </header>
      <div className="flex flex-col gap-5">{children}</div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-4 border-t pt-6">
        {note}
        {onBack ? (
          <Button variant="ghost" disabled={busy} onClick={onBack}>
            <ArrowLeft className="rtl:rotate-180" />
            {t("back")}
          </Button>
        ) : null}
        {onFinishLater ? (
          <Button variant="outline" disabled={busy} onClick={() => void onFinishLater()}>
            {t("finishLater")}
          </Button>
        ) : null}
        <Button
          size="lg"
          className="ms-auto rounded-full px-5"
          disabled={busy || primary.disabled}
          {...("form" in primary ? { type: "submit" as const, form: primary.form } : { onClick: primary.onClick })}
        >
          {primary.label}
        </Button>
      </div>
    </>
  );
}
