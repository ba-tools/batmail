"use client";

import { useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { SlidersHorizontal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { AddressOption } from "@/components/mail/types";
import {
  SEARCH_FOLDERS,
  formatSearchQuery,
  parseSearchQuery,
  type ParsedSearch,
  type SearchFolder,
} from "@/modules/search/domain/search-query";

type TextFilter = "from" | "to";

/** A day `days` before today, in the reader's own calendar. */
function daysAgo(days: number) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * The search's filter chips: each filter in the search is a chip that
 * can be removed, and the Filters menu adds one. They edit the same search
 * text the box shows, so typed operators and chips are one thing.
 */
export function SearchFilters({
  search,
  folder,
  addresses,
  labels,
  onChange,
}: {
  search: string | null;
  /** The folder on screen, kept when filtering starts from a folder view. */
  folder: string | null;
  addresses: AddressOption[];
  labels: string[];
  onChange: (search: string | null) => void;
}) {
  const t = useTranslations("mail.list.filter");
  const tList = useTranslations("mail.list");
  const format = useFormatter();
  const parsed = parseSearchQuery(search);
  const [editing, setEditing] = useState<TextFilter | "dates" | null>(null);

  function apply(change: (next: ParsedSearch) => void) {
    const next: ParsedSearch = structuredClone(parsed);
    // Filtering from a folder view keeps that folder until the reader
    // removes it.
    if (!search && !next.folder && folder && (SEARCH_FOLDERS as readonly string[]).includes(folder)) {
      next.folder = folder as SearchFolder;
    }
    change(next);
    onChange(formatSearchQuery(next) || null);
  }

  const day = (value: string) =>
    format.dateTime(new Date(`${value}T12:00:00`), { day: "numeric", month: "short", year: "numeric" });

  const chips: Array<{ key: string; label: string; remove: () => void }> = [
    ...parsed.from.map((value, index) => ({
      key: `from-${index}`,
      label: t("chipFrom", { value }),
      remove: () => apply((next) => next.from.splice(index, 1)),
    })),
    ...parsed.to.map((value, index) => ({
      key: `to-${index}`,
      label: t("chipTo", { value }),
      remove: () => apply((next) => next.to.splice(index, 1)),
    })),
    ...parsed.addresses.map((value, index) => ({
      key: `address-${index}`,
      label: t("chipAddress", { value }),
      remove: () => apply((next) => next.addresses.splice(index, 1)),
    })),
    ...parsed.labels.map((value, index) => ({
      key: `label-${index}`,
      label: t("chipLabel", { value }),
      remove: () => apply((next) => next.labels.splice(index, 1)),
    })),
    ...(parsed.hasAttachment
      ? [{ key: "attachment", label: t("attachment"), remove: () => apply((next) => void (next.hasAttachment = false)) }]
      : []),
    ...(parsed.unread
      ? [{ key: "unread", label: t("unread"), remove: () => apply((next) => void (next.unread = false)) }]
      : []),
    ...(parsed.starred
      ? [
          {
            key: "starred",
            label: t("folderValue.STARRED"),
            remove: () => apply((next) => void (next.starred = false)),
          },
        ]
      : []),
    ...(parsed.after || parsed.before
      ? [
          {
            key: "date",
            label:
              parsed.after && parsed.before
                ? t("chipBetween", { after: day(parsed.after), before: day(parsed.before) })
                : parsed.after
                  ? t("chipAfter", { date: day(parsed.after) })
                  : t("chipBefore", { date: day(parsed.before!) }),
            remove: () =>
              apply((next) => {
                next.after = null;
                next.before = null;
              }),
          },
        ]
      : []),
    ...(parsed.folder
      ? [
          {
            key: "folder",
            label: t("chipFolder", { folder: t(`folderValue.${parsed.folder}`) }),
            remove: () => apply((next) => void (next.folder = null)),
          },
        ]
      : []),
  ];
  const words = [...parsed.phrases.map((phrase) => `"${phrase}"`), ...parsed.words].join(" ");

  return (
    <div role="group" aria-label={tList("filters")} className="flex flex-wrap items-center gap-1.5 text-xs">
      {words && (
        <FilterChip
          label={tList("searchFor", { query: words })}
          removeLabel={t("remove", { filter: words })}
          onRemove={() =>
            apply((next) => {
              next.words = [];
              next.phrases = [];
            })
          }
        />
      )}
      {chips.map((chip) => (
        <FilterChip
          key={chip.key}
          label={chip.label}
          removeLabel={t("remove", { filter: chip.label })}
          onRemove={chip.remove}
        />
      ))}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" className="h-7 rounded-full px-2.5 text-xs">
            <SlidersHorizontal className="size-3.5" />
            {tList("filters")}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          <DropdownMenuItem onSelect={() => setEditing("from")}>{t("from")}…</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setEditing("to")}>{t("to")}…</DropdownMenuItem>
          {addresses.length > 1 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>{t("address")}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-80 overflow-y-auto">
                {addresses.map((address) => (
                  <DropdownMenuItem
                    key={address.id}
                    onSelect={() => apply((next) => void (next.addresses = [address.emailAddress]))}
                  >
                    {address.emailAddress}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          <DropdownMenuCheckboxItem
            checked={parsed.hasAttachment}
            onCheckedChange={(checked) => apply((next) => void (next.hasAttachment = checked === true))}
          >
            {t("attachment")}
          </DropdownMenuCheckboxItem>
          <DropdownMenuCheckboxItem
            checked={parsed.unread}
            onCheckedChange={(checked) => apply((next) => void (next.unread = checked === true))}
          >
            {t("unread")}
          </DropdownMenuCheckboxItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>{t("date")}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {(
                [
                  ["lastWeek", 7],
                  ["lastMonth", 30],
                  ["lastYear", 365],
                ] as const
              ).map(([key, days]) => (
                <DropdownMenuItem
                  key={key}
                  onSelect={() =>
                    apply((next) => {
                      next.after = daysAgo(days);
                      next.before = null;
                    })
                  }
                >
                  {t(key)}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setEditing("dates")}>{t("customRange")}…</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {labels.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>{t("label")}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-80 overflow-y-auto">
                {labels.map((label) => (
                  <DropdownMenuItem key={label} onSelect={() => apply((next) => void (next.labels = [label]))}>
                    {label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>{t("folder")}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {SEARCH_FOLDERS.map((value) => (
                <DropdownMenuItem key={value} onSelect={() => apply((next) => void (next.folder = value))}>
                  {t(`folderValue.${value}`)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>
      <TextFilterDialog
        kind={editing === "from" || editing === "to" ? editing : null}
        onClose={() => setEditing(null)}
        onApply={(kind, value) => apply((next) => void next[kind].push(value))}
      />
      <DatesDialog
        open={editing === "dates"}
        after={parsed.after}
        before={parsed.before}
        onClose={() => setEditing(null)}
        onApply={(after, before) =>
          apply((next) => {
            next.after = after;
            next.before = before;
          })
        }
      />
    </div>
  );
}

function FilterChip({
  label,
  removeLabel,
  onRemove,
}: {
  label: string;
  removeLabel: string;
  onRemove: () => void;
}) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-secondary py-0.5 ps-2.5 pe-1 text-secondary-foreground">
      <span className="truncate">{label}</span>
      <button
        type="button"
        onClick={onRemove}
        aria-label={removeLabel}
        data-touch-target="square"
        className="inline-flex size-5 items-center justify-center rounded-full hover:bg-background focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <X className="size-3" aria-hidden="true" />
      </button>
    </span>
  );
}

function TextFilterDialog({
  kind,
  onClose,
  onApply,
}: {
  kind: TextFilter | null;
  onClose: () => void;
  onApply: (kind: TextFilter, value: string) => void;
}) {
  const t = useTranslations("mail.list.filter");
  const [value, setValue] = useState("");
  const trimmed = value.trim().replace(/"/g, "");
  return (
    <Dialog
      open={kind !== null}
      onOpenChange={(open) => {
        if (!open) {
          setValue("");
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!kind || !trimmed) return;
            onApply(kind, trimmed);
            setValue("");
            onClose();
          }}
        >
          <DialogHeader>
            <DialogTitle>{kind ? t(kind) : ""}</DialogTitle>
            <DialogDescription>{kind ? t(`${kind}Placeholder`) : ""}</DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            value={value}
            maxLength={254}
            onChange={(event) => setValue(event.target.value)}
            aria-label={kind ? t(kind) : undefined}
            placeholder={kind ? t(`${kind}Placeholder`) : undefined}
          />
          <DialogFooter>
            <Button type="submit" disabled={!trimmed}>
              {t("apply")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DatesDialog({
  open,
  after,
  before,
  onClose,
  onApply,
}: {
  open: boolean;
  after: string | null;
  before: string | null;
  onClose: () => void;
  onApply: (after: string | null, before: string | null) => void;
}) {
  const t = useTranslations("mail.list.filter");
  return (
    <Dialog open={open} onOpenChange={(value) => !value && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const from = String(data.get("after") ?? "") || null;
            const until = String(data.get("before") ?? "") || null;
            onApply(from, until);
            onClose();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("date")}</DialogTitle>
            <DialogDescription>{t("customRange")}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="search-after">{t("after")}</Label>
            <Input id="search-after" name="after" type="date" defaultValue={after ?? ""} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="search-before">{t("before")}</Label>
            <Input id="search-before" name="before" type="date" defaultValue={before ?? ""} />
          </div>
          <DialogFooter>
            <Button type="submit">{t("apply")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
