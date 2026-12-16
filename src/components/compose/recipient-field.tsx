"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { recipientIsValid } from "@/components/compose/use-composer";
import { mailboxDisplayName, parseMailbox } from "@/modules/mailbox/domain/mailbox-address";
import { apiFetch } from "@/platform/http/client-fetch";

export type ContactSuggestion = { address: string; name: string | null };

const SUGGEST_DELAY_MS = 120;

async function fetchSuggestions(query: string, exclude: string[], signal: AbortSignal) {
  const params = new URLSearchParams({ q: query });
  for (const address of exclude) params.append("exclude", address);
  const response = await apiFetch(`/api/contacts?${params}`, { cache: "no-store", signal });
  if (!response.ok) return [];
  const body = (await response.json()) as { data?: ContactSuggestion[] };
  return body.data ?? [];
}

/**
 * Typed or pasted text as recipients: commas, semicolons and line breaks
 * separate them; spaces separate bare addresses, and a name before one
 * address stays with it ("Anna Lindqvist anna@x.example").
 */
export function splitRecipients(text: string): string[] {
  // Separators inside "quotes" or <angle brackets> belong to the entry.
  const pieces: string[] = [];
  let current = "";
  let quoted = false;
  let angled = false;
  for (const character of text) {
    if (character === '"' && !angled) quoted = !quoted;
    else if (character === "<" && !quoted) angled = true;
    else if (character === ">" && !quoted) angled = false;
    if (!quoted && !angled && /[,;\n]/.test(character)) {
      pieces.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  pieces.push(current);
  return pieces
    .map((piece) => piece.trim())
    .filter(Boolean)
    .flatMap((piece) => {
      if (piece.includes("<")) return [piece];
      const tokens = piece.split(/\s+/);
      const addresses = tokens.filter((token) => token.includes("@"));
      if (addresses.length === tokens.length) return tokens;
      if (addresses.length === 1) {
        const name = tokens.filter((token) => !token.includes("@")).join(" ").replace(/["\\]/g, "");
        return [`"${name}" <${addresses[0]}>`];
      }
      return [piece];
    });
}

/** A suggestion as a recipient: with the person's name when there is one. */
export function suggestionValue(suggestion: ContactSuggestion) {
  const name = suggestion.name?.replace(/["\\<>]/g, "").trim();
  return name ? `"${name}" <${suggestion.address}>` : suggestion.address;
}

/**
 * Addresses as removable chips. Typing suggests people you have mailed and
 * been mailed by; a comma, Enter, or a space after a full address adds
 * what was typed.
 */
export function RecipientField({
  label,
  values,
  onChange,
  autoFocus,
}: {
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  autoFocus?: boolean;
}) {
  const t = useTranslations("compose");
  const id = useId();
  const listId = `${id}-suggestions`;
  const [draft, setDraft] = useState("");
  const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([]);
  const [highlighted, setHighlighted] = useState(0);
  const [open, setOpen] = useState(false);
  const choosing = useRef(false);

  const query = draft.trim();
  const excluded = values.map((value) => parseMailbox(value).address.toLowerCase());
  const excludedKey = excluded.join(",");
  useEffect(() => {
    if (!query || query.length > 100) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSuggestions([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetchSuggestions(query, excludedKey ? excludedKey.split(",") : [], controller.signal)
        .then((found) => {
          setSuggestions(found);
          setHighlighted(0);
        })
        .catch(() => undefined);
    }, SUGGEST_DELAY_MS);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [query, excludedKey]);

  const showing = open && query.length > 0 && suggestions.length > 0;

  function add(items: string[]) {
    const known = new Set(values.map((value) => parseMailbox(value).address.toLowerCase()));
    const fresh: string[] = [];
    for (const item of items) {
      const key = parseMailbox(item).address.toLowerCase();
      if (!item || known.has(key)) continue;
      known.add(key);
      fresh.push(item);
    }
    if (fresh.length > 0) onChange([...values, ...fresh]);
    setDraft("");
    setSuggestions([]);
  }

  function commit(text: string) {
    add(splitRecipients(text));
  }

  function choose(suggestion: ContactSuggestion) {
    add([suggestionValue(suggestion)]);
    setOpen(false);
  }

  return (
    <div className="relative flex min-h-11 flex-wrap items-center gap-1 border-b px-3 py-1">
      <label htmlFor={id} className="me-1 w-12 shrink-0 text-sm text-muted-foreground">
        {label}
      </label>
      {values.map((value) => {
        const valid = recipientIsValid(value);
        return (
          <span
            key={value}
            className={cn(
              "inline-flex max-w-full items-center gap-1 rounded-full py-0.5 ps-2.5 pe-1 text-sm",
              valid ? "bg-muted" : "bg-destructive/10 text-destructive",
            )}
            title={valid ? value : t("invalidAddress", { address: value })}
          >
            <span className="truncate">{mailboxDisplayName(value)}</span>
            {!valid && <span className="sr-only">{t("invalidAddress", { address: value })}</span>}
            <button
              type="button"
              onClick={() => onChange(values.filter((entry) => entry !== value))}
              aria-label={t("removeRecipient", { address: value })}
              data-touch-target="square"
              className="inline-flex size-5 items-center justify-center rounded-full hover:bg-background focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </span>
        );
      })}
      <input
        id={id}
        value={draft}
        autoFocus={autoFocus}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showing}
        aria-controls={listId}
        aria-activedescendant={showing ? `${listId}-${highlighted}` : undefined}
        autoComplete="off"
        spellCheck={false}
        inputMode="email"
        onFocus={() => setOpen(true)}
        onChange={(event) => {
          const value = event.target.value;
          setOpen(true);
          // A comma or semicolon ends an entry; a space ends one only after a
          // full address, so names can be typed to find someone.
          if (/[,;]$/.test(value) || (/\s$/.test(value) && /@/.test(value))) commit(value);
          else setDraft(value);
        }}
        onKeyDown={(event) => {
          if (showing && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            setHighlighted((index) => (index + step + suggestions.length) % suggestions.length);
          } else if (showing && (event.key === "Enter" || event.key === "Tab") && suggestions[highlighted]) {
            event.preventDefault();
            choose(suggestions[highlighted]);
          } else if (showing && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
          } else if (event.key === "Enter" && draft.trim()) {
            event.preventDefault();
            commit(draft);
          } else if (event.key === "Backspace" && !draft && values.length > 0) {
            onChange(values.slice(0, -1));
          }
        }}
        onBlur={() => {
          if (choosing.current) return;
          setOpen(false);
          commit(draft);
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData("text");
          if (/[,;\s]/.test(text.trim())) {
            event.preventDefault();
            commit(`${draft}${text}`);
          }
        }}
        className="min-w-[8rem] flex-1 bg-transparent py-1 text-sm outline-none"
      />
      <span className="sr-only" role="status" aria-live="polite">
        {open && query ? t("suggestionCount", { count: suggestions.length }) : ""}
      </span>
      {showing && (
        <ul
          id={listId}
          role="listbox"
          aria-label={t("suggestions")}
          className="absolute inset-x-3 top-full z-50 mt-1 max-h-72 overflow-y-auto rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-overlay"
        >
          {suggestions.map((suggestion, index) => (
            <li
              key={suggestion.address}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === highlighted}
              className={cn(
                "flex cursor-pointer flex-col rounded-sm px-2 py-1.5 text-sm",
                index === highlighted && "bg-accent text-accent-foreground",
              )}
              onMouseEnter={() => setHighlighted(index)}
              onMouseDown={(event) => {
                // Keep the input focused, so its blur doesn't add the half-typed text.
                event.preventDefault();
                choosing.current = true;
              }}
              onClick={() => {
                choosing.current = false;
                choose(suggestion);
              }}
            >
              {suggestion.name ? (
                <>
                  <span className="truncate font-medium">{suggestion.name}</span>
                  <span className="truncate text-xs text-muted-foreground">{suggestion.address}</span>
                </>
              ) : (
                <span className="truncate">{suggestion.address}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
