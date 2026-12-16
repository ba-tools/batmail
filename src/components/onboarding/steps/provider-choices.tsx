"use client";

import { useId } from "react";
import { useTranslations } from "next-intl";
import { Ban, Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { ProviderBeta } from "@/components/brand/provider-beta";
import { ProviderLogo } from "@/components/brand/provider-logos";
import { Badge } from "@/components/ui/badge";
import {
  SETUP_PROVIDERS,
  type Direction,
  type DirectionChoice,
  type SetupProvider,
} from "@/modules/onboarding/domain/onboarding";

// Sized by eye, so the three logos look equally large.
export const LOGO_SIZE: Record<SetupProvider, string> = { resend: "size-[1.125rem]", ses: "size-6.5", cloudflare: "size-6.5" };

/** One direction's providers as cards, one of them chosen; the last turns the direction off. */
export function ProviderChoices({
  way,
  value,
  disabled,
  onChange,
}: {
  way: Direction;
  value: DirectionChoice | null;
  disabled?: boolean;
  onChange: (value: DirectionChoice) => void;
}) {
  const t = useTranslations("onboarding.providers");
  const name = useId();
  return (
    <fieldset disabled={disabled} className="flex min-w-0 flex-col">
      <legend className="mb-3 flex w-full items-center justify-between gap-2">
        <span className="font-bold">{t(way)}</span>{" "}
        <Badge variant="secondary">{t(`${way}Badge`)}</Badge>
      </legend>
      <div className="flex flex-col gap-2.5">
        {[...SETUP_PROVIDERS, "none" as const].map((option) => {
          const id = `${name}-${option}`;
          const checked = value === option;
          return (
            <label
              key={option}
              htmlFor={id}
              className={cn(
                // Two lines of hint fit, so the cards line up across the columns.
                "flex min-h-20 cursor-pointer items-center gap-3 rounded-2xl border bg-card px-3.5 py-2.5",
                "transition-[background-color,border-color,box-shadow] duration-(--motion-fast) ease-(--ease-standard)",
                "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background",
                checked ? "border-brand bg-brand-soft shadow-raised" : "hover:border-border-strong hover:bg-muted/50",
              )}
            >
              <input
                id={id}
                type="radio"
                name={name}
                value={option}
                checked={checked}
                aria-labelledby={`${id}-title`}
                aria-describedby={`${id}-beta ${id}-hint`}
                onChange={() => onChange(option)}
                className="sr-only"
              />
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-10 shrink-0 items-center justify-center rounded-xl transition-colors duration-(--motion-fast)",
                  checked ? "bg-brand text-white dark:text-background" : "bg-secondary text-foreground",
                )}
              >
                {option === "none" ? (
                  <Ban className="size-icon-lg" />
                ) : (
                  <ProviderLogo provider={option} className={LOGO_SIZE[option]} />
                )}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-center gap-2">
                  <span id={`${id}-title`} className="text-sm font-semibold">
                    {option === "none" ? t(`none.${way}.title`) : t(`option.${option}.title`)}
                  </span>
                  <span id={`${id}-beta`} className="contents">
                    <ProviderBeta provider={option} />
                  </span>
                </span>
                <span id={`${id}-hint`} className="text-xs text-muted-foreground">
                  {option === "none" ? t(`none.${way}.hint`) : t(`option.${option}.${way}`)}
                </span>
              </span>
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-5 shrink-0 items-center justify-center rounded-full border transition-colors duration-(--motion-fast)",
                  checked ? "border-transparent bg-brand text-white dark:text-background" : "border-input",
                )}
              >
                {checked ? <Check className="size-3.5" strokeWidth={3} /> : null}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
