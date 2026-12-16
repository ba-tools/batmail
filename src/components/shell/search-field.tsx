"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { useShellState } from "@/components/shell/shell-state";
import { mailboxHref, readScope } from "@/components/mail/mailbox-scope";
import { quickFilter } from "@/components/mail/quick-filter";

/** Operators offered under an empty search field, in the order people reach for them. */
const OPERATORS = [
  { insert: "from:", key: "from" },
  { insert: "to:", key: "to" },
  { insert: "has:attachment ", key: "attachment" },
  { insert: "is:unread ", key: "unread" },
  { insert: "is:starred ", key: "starred" },
  { insert: "in:", key: "folder" },
  { insert: "label:", key: "label" },
  { insert: "after:", key: "after" },
  { insert: "before:", key: "before" },
] as const;

/**
 * Search: an icon until it is used, then a field that opens over the folder
 * tabs. It is always the same search box (so `/`, the installed app's Search
 * shortcut and screen readers find it), only its width changes.
 */
export function SearchField() {
  const t = useTranslations("shell");
  const router = useRouter();
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const { searchRef, focusSearch } = useShellState();
  const scope = readScope(searchParams);
  // The Unread switch is a search too, but it isn't typed here.
  const current = quickFilter(scope).plain ? "" : (scope.search ?? "");
  const [value, setValue] = useState(current);
  const [focused, setFocused] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const focusAsked = searchParams.get("focus") === "search";
  const expanded = focused || value.length > 0 || current.length > 0;

  // The installed app's "Search" shortcut opens `/?focus=search`: put the
  // cursor in the search field, then drop the request from the address.
  useEffect(() => {
    if (!focusAsked) return;
    focusSearch();
    const rest = new URLSearchParams(searchParams.toString());
    rest.delete("focus");
    const query = rest.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [focusAsked, focusSearch, pathname, router, searchParams]);

  // Follow the URL when it changes elsewhere (back button, a sidebar link).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setValue(current);
  }, [current]);

  function submit(next: string) {
    const search = next.trim() || null;
    // A new search looks in all mail (every folder but Trash); `in:` or the
    // Folder filter narrows it. Clearing it goes back to the folder.
    router.push(
      mailboxHref({
        ...scope,
        drafts: false,
        label: search ? null : scope.label,
        folder: search ? null : scope.drafts ? "INBOX" : (scope.folder ?? "INBOX"),
        search,
      }),
    );
  }

  function insertOperator(operator: string) {
    const input = searchRef.current;
    const base = value.length > 0 && !value.endsWith(" ") ? `${value} ` : value;
    const next = `${base}${operator}`;
    setValue(next);
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(next.length, next.length);
    });
  }

  return (
    <div className="relative size-11 shrink-0" data-slot="search-slot">
      <form
        ref={formRef}
        role="search"
        data-expanded={expanded || undefined}
        className={cn(
          "absolute end-0 top-0 z-20 h-11 w-11 transition-[width] duration-(--motion-base) ease-(--ease-standard)",
          "data-expanded:w-[min(36rem,calc(100vw-6.5rem))] md:data-expanded:w-[min(36rem,max(15rem,calc(100vw-var(--sidebar-width)-17rem)))]",
        )}
        onSubmit={(event) => {
          event.preventDefault();
          submit(value);
          searchRef.current?.blur();
        }}
        onFocus={() => setFocused(true)}
        onBlur={(event) => {
          if (!formRef.current?.contains(event.relatedTarget as Node | null)) setFocused(false);
        }}
      >
        <Search
          className="pointer-events-none absolute start-3.5 top-1/2 z-10 size-icon-md -translate-y-1/2 text-foreground"
          aria-hidden="true"
        />
        <input
          ref={searchRef}
          type="search"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              if (value && value !== current) setValue(current);
              event.currentTarget.blur();
            }
          }}
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchLabel")}
          enterKeyHint="search"
          autoComplete="off"
          className={cn(
            "h-11 w-full cursor-pointer rounded-full border border-transparent bg-transparent ps-11 pe-3 text-sm outline-none",
            "transition-[background-color,border-color,box-shadow] duration-(--motion-fast) ease-(--ease-standard)",
            "placeholder:text-transparent hover:bg-muted [&::-webkit-search-cancel-button]:hidden",
            "focus-visible:ring-2 focus-visible:ring-ring",
            expanded &&
              "cursor-text border-border bg-background pe-20 shadow-raised placeholder:text-muted-foreground hover:bg-background",
          )}
        />
        {expanded && (
          <div className="absolute end-2 top-1/2 flex -translate-y-1/2 items-center gap-1 animate-swap-in">
            {value ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-8 rounded-full"
                aria-label={t("clearSearch")}
                onClick={() => {
                  setValue("");
                  if (current) submit("");
                  searchRef.current?.focus();
                }}
              >
                <X />
              </Button>
            ) : (
              <Kbd className="hidden md:inline-flex" aria-hidden="true">
                /
              </Kbd>
            )}
          </div>
        )}
        {focused && value.length === 0 && (
          <div
            className="absolute inset-x-0 top-[calc(100%+0.5rem)] origin-top rounded-2xl border bg-popover p-3 text-popover-foreground shadow-overlay animate-in fade-in-0 zoom-in-[0.98] duration-(--motion-base) ease-(--ease-enter)"
            data-slot="search-operators"
          >
            <p className="mb-2 text-overline font-semibold tracking-[0.06em] text-muted-foreground uppercase" id="search-operators-title">
              {t("operatorsTitle")}
            </p>
            <ul className="flex flex-wrap gap-1.5" aria-labelledby="search-operators-title">
              {OPERATORS.map((operator) => (
                <li key={operator.key}>
                  <button
                    type="button"
                    // Keep the cursor in the field.
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => insertOperator(operator.insert)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full border bg-background px-3 text-xs transition-colors duration-(--motion-fast) hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    data-touch-target
                  >
                    <code className="font-mono text-[0.75rem] font-semibold text-foreground">{operator.insert.trim()}</code>
                    <span className="text-muted-foreground">{t(`operators.${operator.key}`)}</span>
                  </button>
                </li>
              ))}
            </ul>
            <p className="mt-2.5 text-xs text-muted-foreground">{t("operatorsHint")}</p>
          </div>
        )}
      </form>
    </div>
  );
}
