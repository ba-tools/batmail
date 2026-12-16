"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import {
  Archive,
  CloudDownload,
  FilePenLine,
  Inbox,
  Star,
  Mail,
  MailOpen,
  RefreshCw,
  RotateCcw,
  SearchX,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  WifiOff,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { LabelMenu } from "@/components/mail/label-menu";
import { MessageRow, type SwipeAction } from "@/components/mail/message-row";
import { useMailDates } from "@/components/mail/mail-format";
import {
  mailboxHref,
  type MailboxScope,
} from "@/components/mail/mailbox-scope";
import { SearchFilters } from "@/components/mail/search-filters";
import { quickFilter, quickFilterHref } from "@/components/mail/quick-filter";
import { cn } from "@/lib/utils";
import { canChange, rowKey, rowOpens } from "@/components/mail/conversation";
import type {
  AddressOption,
  DraftListItem,
  ItemKey,
  MailListItem,
} from "@/components/mail/types";
import type { ListStatus } from "@/components/mail/use-message-list";

type ListProps = {
  scope: MailboxScope;
  title: string;
  scopeLabel: string;
  items: MailListItem[];
  status: ListStatus;
  hasMore: boolean;
  /** Every row the list matches (capped at 10,000 when counted). */
  total: number;
  /** "All results" is chosen: actions apply to every match, loaded or not. */
  allResults: boolean;
  onSelectAllResults: (value: boolean) => void;
  loadingMore: boolean;
  loadMoreFailed: boolean;
  selected: Set<ItemKey>;
  activeKey: ItemKey | null;
  /** The row shown in the reading pane. */
  openKey: ItemKey | null;
  labels: string[];
  canEmptyTrash: boolean;
  busy: boolean;
  announcement: string;
  online: boolean;
  newerWaiting: boolean;
  onShowNewer: () => void;
  onOpen: (item: MailListItem) => void;
  onToggle: (item: MailListItem, selected: boolean) => void;
  onSelectAll: (selected: boolean) => void;
  onFocusRow: (item: MailListItem) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onRefresh: () => void;
  onClearScope: () => void;
  onClearSearch: () => void;
  /** Replaces the search text (the filter chips edit it). */
  onSearch: (search: string | null) => void;
  addresses: AddressOption[];
  onCheckMissedMail: () => void;
  onEmptyTrash: () => void;
  onBulk: (action: BulkKind) => void;
  onLabel: (label: string, add: boolean) => void;
  onToggleStar: (item: MailListItem) => void;
  onSwipe: (item: MailListItem, action: SwipeAction) => void;
};

/** The list counts this far, then says "more than". */
const MAX_COUNTED = 10_000;

export type BulkKind =
  | "trash"
  | "restore"
  | "read"
  | "unread"
  | "archive"
  | "moveToInbox"
  | "star"
  | "unstar"
  | "spam"
  | "notSpam";

export function MessageListPane(props: ListProps) {
  const t = useTranslations("mail.list");
  const {
    scope,
    items,
    status,
    selected,
    activeKey,
    openKey,
    hasMore,
  } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const selectedItems = items.filter((item) => selected.has(rowKey(item)));
  const allSelected = items.length > 0 && selectedItems.length === items.length;
  const someSelected = selectedItems.length > 0 && !allSelected;
  const selectionMode = selectedItems.length > 0;
  const totalCapped = props.total >= MAX_COUNTED;
  // Everything loaded is selected, and the list holds more than that.
  const canSelectAllResults =
    allSelected && status === "ready" && (hasMore || props.total > items.length);
  const allRead = selectedItems.length > 0 && selectedItems.every((item) => item.isRead);
  const inTrash = scope.folder === "TRASH";
  const inArchive = scope.folder === "ARCHIVE";
  const allStarred = selectedItems.length > 0 && selectedItems.every((item) => item.isStarred);
  const canArchive = selectedItems.some((item) => canChange("archive", item));
  const inSpam = scope.folder === "SPAM";
  const canReportSpam = selectedItems.some((item) => canChange("spam", item));
  const appliedLabels = new Set(
    props.labels.filter(
      (label) =>
        selectedItems.length > 0 &&
        selectedItems.every((item) => item.labels.includes(label)),
    ),
  );

  // Infinite scroll on keyset pagination.
  const onLoadMore = props.onLoadMore;
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = scrollRef.current;
    if (!sentinel || !root || !hasMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onLoadMore();
      },
      { root, rootMargin: "400px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, onLoadMore, items.length]);

  // New mail arriving above never moves what the reader is looking at: the
  // first visible row is remembered as they scroll and kept in place when
  // the list changes. At the very top, new mail simply shows at the top.
  const anchor = useRef<{ key: string | null; offset: number }>({ key: null, offset: 0 });
  const captureAnchor = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    if (element.scrollTop <= 0) {
      anchor.current = { key: null, offset: 0 };
      return;
    }
    const top = element.getBoundingClientRect().top;
    for (const row of element.querySelectorAll<HTMLElement>("li[data-key]")) {
      const bounds = row.getBoundingClientRect();
      if (bounds.bottom > top) {
        anchor.current = { key: row.dataset.key ?? null, offset: bounds.top - top };
        return;
      }
    }
  }, []);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    const { key, offset } = anchor.current;
    if (element && key) {
      const row = element.querySelector<HTMLElement>(`li[data-key="${CSS.escape(key)}"]`);
      if (row) {
        const now = row.getBoundingClientRect().top - element.getBoundingClientRect().top;
        element.scrollTop += now - offset;
      }
    }
    captureAnchor();
  }, [items, captureAnchor]);

  // Keep the keyboard cursor in view.
  useEffect(() => {
    if (!activeKey) return;
    const row = scrollRef.current?.querySelector('[data-active="true"]');
    row?.scrollIntoView({ block: "nearest" });
  }, [activeKey]);

  const groups = useDateGroups(items);

  // Once a list has shown, rows that join it (new mail, older pages) fade in.
  const [settled, setSettled] = useState<string | null>(null);
  const listKey = `${JSON.stringify(scope)}`;
  useEffect(() => {
    if (status !== "ready") return;
    const frame = requestAnimationFrame(() => setSettled(listKey));
    return () => cancelAnimationFrame(frame);
  }, [listKey, status]);

  return (
    <section
      aria-labelledby="mailbox-title"
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <ListHeader {...props} />
      <div className="flex h-14 shrink-0 items-center gap-1 ps-3 pe-2 sm:ps-4">
        <label
          className="flex size-11 items-center justify-center"
          data-touch-target="square"
        >
          <Checkbox
            checked={allSelected ? true : someSelected ? "indeterminate" : false}
            disabled={items.length === 0}
            onCheckedChange={(checked) => props.onSelectAll(checked === true)}
            aria-label={t("selectAll")}
            className="size-[1.125rem] rounded-[0.3125rem]"
          />
        </label>
        {selectionMode ? (
          <div
            // The count never gives way; on a narrow list the actions scroll
            // sideways instead.
            className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto animate-swap-in"
            role="toolbar"
            aria-label={t("bulkActions")}
          >
            <span className="me-1 shrink-0 text-sm font-semibold whitespace-nowrap" aria-live="polite">
              {props.allResults
                ? totalCapped
                  ? t("totalCapped", { count: props.total })
                  : t("allResultsCount", { count: props.total })
                : t("selected", { count: selectedItems.length })}
            </span>
            <IconAction
              label={allRead ? t("markUnread") : t("markRead")}
              disabled={props.busy}
              onClick={() => props.onBulk(allRead ? "unread" : "read")}
            >
              {allRead ? <Mail /> : <MailOpen />}
            </IconAction>
            {inArchive ? (
              <IconAction
                label={t("moveToInbox")}
                disabled={props.busy}
                onClick={() => props.onBulk("moveToInbox")}
              >
                <Inbox />
              </IconAction>
            ) : canArchive ? (
              <IconAction
                label={t("archive")}
                disabled={props.busy}
                onClick={() => props.onBulk("archive")}
              >
                <Archive />
              </IconAction>
            ) : null}
            {inSpam ? (
              <IconAction label={t("notSpam")} disabled={props.busy} onClick={() => props.onBulk("notSpam")}>
                <ShieldCheck />
              </IconAction>
            ) : canReportSpam ? (
              <IconAction label={t("reportSpam")} disabled={props.busy} onClick={() => props.onBulk("spam")}>
                <ShieldAlert />
              </IconAction>
            ) : null}
            <IconAction
              label={allStarred ? t("unstar") : t("star")}
              disabled={props.busy}
              onClick={() => props.onBulk(allStarred ? "unstar" : "star")}
            >
              <Star className={allStarred ? "fill-current" : undefined} />
            </IconAction>
            {inTrash ? (
              <IconAction
                label={t("restore")}
                disabled={props.busy}
                onClick={() => props.onBulk("restore")}
              >
                <RotateCcw />
              </IconAction>
            ) : (
              <IconAction
                label={t("trash")}
                disabled={props.busy}
                onClick={() => props.onBulk("trash")}
              >
                <Trash2 />
              </IconAction>
            )}
            <LabelMenu
              labels={props.labels}
              applied={appliedLabels}
              disabled={props.busy}
              onChange={props.onLabel}
            />
            <IconAction
              label={t("clearSelection")}
              onClick={() => props.onSelectAll(false)}
              className="ms-auto"
            >
              <X />
            </IconAction>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-0.5">
            <ReadFilter scope={scope} />
            <div className="flex-1" />
            {props.canEmptyTrash && (
              <Button
                variant="ghost"
                size="sm"
                className="me-1 rounded-full text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={props.busy}
                onClick={props.onEmptyTrash}
              >
                <Trash2 />
                {t("emptyTrash")}
              </Button>
            )}
            {scope.folder === "INBOX" && !scope.search && (
              <IconAction
                label={t("checkMissedMail")}
                disabled={props.busy}
                onClick={props.onCheckMissedMail}
              >
                <CloudDownload />
              </IconAction>
            )}
            <IconAction label={t("refresh")} onClick={props.onRefresh} className="[&_svg]:transition-transform [&_svg]:duration-(--motion-slow) active:[&_svg]:rotate-180">
              <RefreshCw />
            </IconAction>
          </div>
        )}
      </div>
      {canSelectAllResults && (
        <div className="mx-3 mb-2 flex shrink-0 flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-xl bg-muted px-4 py-2 text-center text-sm animate-swap-in">
          {props.allResults ? (
            <>
              <span>
                {totalCapped
                  ? t("allResultsSelectedCapped", { count: props.total })
                  : t("allResultsSelected", { count: props.total })}
              </span>
              <Button variant="link" size="sm" className="h-auto p-0 text-brand-soft-foreground" onClick={() => props.onSelectAll(false)}>
                {t("clearSelection")}
              </Button>
            </>
          ) : (
            <>
              <span>{t("allLoadedSelected", {
                count: items.length,
                unit: items.some((item) => item.conversation) ? "conversation" : "message",
              })}</span>
              <Button
                variant="link"
                size="sm"
                className="h-auto p-0 text-brand-soft-foreground"
                onClick={() => props.onSelectAllResults(true)}
              >
                {totalCapped
                  ? t("selectAllResultsCapped", { count: props.total })
                  : t("selectAllResults", { count: props.total })}
              </Button>
            </>
          )}
        </div>
      )}
      <div className="sr-only" role="status" aria-live="polite">
        {props.announcement}
      </div>
      {props.newerWaiting && (
        <div className="mx-3 mb-2 flex shrink-0 items-center justify-between gap-2 rounded-xl bg-brand-soft px-4 py-2 text-sm text-brand-soft-foreground animate-swap-in" role="status">
          <span>{t("newerWaiting")}</span>
          <Button size="sm" variant="outline" className="rounded-full" onClick={props.onShowNewer}>
            {t("showNewer")}
          </Button>
        </div>
      )}
      <div
        ref={scrollRef}
        onScroll={captureAnchor}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-24 [overflow-anchor:none] md:pb-4"
        aria-busy={status === "loading"}
        data-list-settled={settled === listKey || undefined}
      >
        {status === "loading" ? (
          <ListSkeleton />
        ) : status === "error" ? (
          props.online ? (
            <ListState
              icon={RefreshCw}
              title={t("degradedTitle")}
              body={t("degradedBody")}
              action={
                <Button variant="outline" onClick={props.onRetry}>
                  {t("retry")}
                </Button>
              }
            />
          ) : (
            <ListState
              icon={WifiOff}
              title={t("offlineTitle")}
              body={t("offlineBody")}
              action={
                <Button variant="outline" asChild>
                  <Link href="/offline">{t("offlineCompose")}</Link>
                </Button>
              }
            />
          )
        ) : items.length === 0 ? (
          scope.search && !quickFilter(scope).plain ? (
            <ListState
              icon={SearchX}
              title={t("noResultsTitle")}
              body={t("noResultsBody")}
            />
          ) : (
            <EmptyFolder folder={scope.folder ?? quickFilter(scope).folder} />
          )
        ) : (
          <>
            {/* Headings and lists sit straight in the scroller, so each
                heading sticks until the next one takes its place. */}
            {groups.map((group) => (
                <Fragment key={group.key}>
                  <h2
                    id={`mail-group-${group.key}`}
                    className="sticky top-0 z-10 bg-background px-5 pt-3 pb-1.5 text-overline font-semibold tracking-[0.06em] text-muted-foreground uppercase sm:px-6"
                  >
                    {group.label}
                  </h2>
                  <ul
                    key={`${listKey}:${group.key}`}
                    aria-labelledby={`mail-group-${group.key}`}
                    className="flex flex-col gap-px animate-in fade-in-0 duration-(--motion-base) ease-(--ease-enter)"
                  >
                    {group.items.map((item) => {
                      const key = rowKey(item);
                      return (
                        <MessageRow
                          key={key}
                          item={item}
                          href={mailboxHref(scope, rowOpens(item))}
                          selected={selected.has(key)}
                          active={activeKey === key}
                          opened={openKey === key}
                          selectionMode={selectionMode}
                          showAddress={!scope.accountId}
                          onOpen={props.onOpen}
                          onToggle={props.onToggle}
                          onFocusRow={props.onFocusRow}
                          onToggleStar={props.onToggleStar}
                          onSwipe={props.onSwipe}
                        />
                      );
                    })}
                  </ul>
                </Fragment>
            ))}
            <div ref={sentinelRef} className="flex min-h-12 items-center justify-center p-3">
              {props.loadingMore ? (
                <span className="text-sm text-muted-foreground" role="status">
                  {t("loadingMore")}
                </span>
              ) : props.loadMoreFailed ? (
                <Button variant="ghost" size="sm" onClick={onLoadMore}>
                  {t("loadMoreFailed")}
                </Button>
              ) : !hasMore && items.length > 10 ? (
                <span className="text-xs text-muted-foreground">{t("end")}</span>
              ) : null}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

/**
 * The list's date headings: Today, Yesterday, This week, This month, then
 * each earlier month, in the reader's own calendar. A heading starts each
 * run of mail from the same span.
 */
function useDateGroups(items: MailListItem[]) {
  const t = useTranslations("mail.list.group");
  const format = useFormatter();
  return useMemo(() => {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const day = 86_400_000;
    const span = (iso: string): { id: string; label: string } => {
      const date = new Date(iso);
      const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
      if (start >= today) return { id: "today", label: t("today") };
      if (start >= today - day) return { id: "yesterday", label: t("yesterday") };
      if (start >= today - 6 * day) return { id: "week", label: t("thisWeek") };
      if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth()) {
        return { id: "month", label: t("thisMonth") };
      }
      const sameYear = date.getFullYear() === now.getFullYear();
      return {
        id: `${date.getFullYear()}-${date.getMonth()}`,
        label: format.dateTime(date, sameYear ? { month: "long" } : { month: "long", year: "numeric" }),
      };
    };
    const groups: Array<{ id: string; key: string; label: string; items: MailListItem[] }> = [];
    // Keys stay put when a newer span is added above (no rows remount).
    const seen = new Map<string, number>();
    for (const item of items) {
      const { id, label } = span(item.createdAt);
      const last = groups.at(-1);
      if (last && last.id === id) {
        last.items.push(item);
        continue;
      }
      const repeat = seen.get(id) ?? 0;
      seen.set(id, repeat + 1);
      groups.push({ id, key: repeat === 0 ? id : `${id}-${repeat}`, label, items: [item] });
    }
    return groups;
  }, [format, items, t]);
}

/** All or Unread: the folder on screen, or only what's unread in it. */
function ReadFilter({ scope }: { scope: MailboxScope }) {
  const t = useTranslations("mail.list");
  const quick = quickFilter(scope);
  // Search results have their own Unread filter.
  if (!quick.plain) return null;
  const options = [
    { id: "all", unread: false, label: t("filterAll") },
    { id: "unread", unread: true, label: t("filterUnread") },
  ] as const;
  return (
    <div
      role="group"
      aria-label={t("readFilter")}
      className="relative inline-grid h-11 grid-cols-2 items-center rounded-full bg-muted p-1 text-sm md:h-9"
    >
      <span
        aria-hidden="true"
        className={cn(
          "absolute inset-y-1 start-1 w-[calc(50%-0.25rem)] rounded-full bg-background shadow-raised ring-1 ring-border/60",
          "transition-[translate] duration-(--motion-base) ease-(--ease-standard)",
          quick.unread && "translate-x-full rtl:-translate-x-full",
        )}
      />
      {options.map((option) => {
        const current = quick.unread === option.unread;
        return (
          <Link
            key={option.id}
            href={quickFilterHref(scope, option.unread)}
            scroll={false}
            aria-current={current ? "true" : undefined}
            className={cn(
              "relative z-10 inline-flex h-9 min-w-16 items-center justify-center rounded-full px-3 font-semibold outline-none",
              "transition-colors duration-(--motion-fast) focus-visible:ring-2 focus-visible:ring-ring",
              current ? "text-foreground" : "text-muted-foreground hover:text-foreground",
              "md:h-7",
            )}
          >
            {option.label}
          </Link>
        );
      })}
    </div>
  );
}

function EmptyFolder({ folder }: { folder: MailboxScope["folder"] }) {
  const t = useTranslations("mail.list");
  if (folder === "TRASH") {
    return <ListState icon={Trash2} title={t("emptyTrashTitle")} body={t("emptyTrashBody")} />;
  }
  if (folder === "ARCHIVE") {
    return <ListState icon={Archive} title={t("emptyArchiveTitle")} body={t("emptyArchiveBody")} />;
  }
  if (folder === "STARRED") {
    return <ListState icon={Star} title={t("emptyStarredTitle")} body={t("emptyStarredBody")} />;
  }
  if (folder === "SPAM") {
    return <ListState icon={ShieldCheck} title={t("emptySpamTitle")} body={t("emptySpamBody")} />;
  }
  return <ListState icon={Inbox} title={t("emptyTitle")} body={t("emptyBody")} />;
}

function ListHeader(props: ListProps) {
  const t = useTranslations("mail.list");
  const { scope } = props;
  const quick = quickFilter(scope);
  // Folder views are named by their tab; labels and searches by a title here.
  const titleShown = !quick.plain || Boolean(quick.label) || Boolean(scope.label);
  return (
    <header className="flex shrink-0 flex-col gap-2 px-4 pt-3 sm:px-6">
      <h1
        id="mailbox-title"
        className={cn("min-w-0 truncate text-title font-semibold", !titleShown && "sr-only")}
      >
        {props.title}
      </h1>
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <ScopeChip
          label={props.scopeLabel}
          clearLabel={t("showAllAddresses")}
          onClear={scope.accountId || scope.domainId ? props.onClearScope : undefined}
        />
        {scope.search && !quick.plain && (
          <button
            type="button"
            onClick={props.onClearSearch}
            className="rounded-full px-1.5 py-0.5 font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {t("clearSearch")}
          </button>
        )}
        <SearchFilters
          search={quick.plain ? null : scope.search}
          folder={scope.folder ?? quick.folder}
          addresses={props.addresses}
          labels={props.labels}
          onChange={props.onSearch}
        />
      </div>
    </header>
  );
}

function ScopeChip({
  label,
  clearLabel,
  onClear,
}: {
  label: string;
  clearLabel: string;
  onClear?: () => void;
}) {
  return (
    <span
      key={label}
      className="inline-flex h-7 max-w-full items-center gap-1 rounded-full bg-muted ps-3 pe-1 font-medium text-muted-foreground animate-swap-in"
    >
      <span className="truncate">{label}</span>
      {onClear ? (
        <button
          type="button"
          onClick={onClear}
          aria-label={clearLabel}
          data-touch-target="square"
          className="inline-flex size-5 items-center justify-center rounded-full hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      ) : (
        <span className="w-1.5" />
      )}
    </span>
  );
}

export function IconAction({
  label,
  children,
  className,
  ...props
}: React.ComponentProps<typeof Button> & { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          className={cn("rounded-full text-muted-foreground hover:text-foreground", className)}
          {...props}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function ListSkeleton() {
  const t = useTranslations("mail.list");
  return (
    <div role="status" aria-label={t("loading")} className="flex flex-col gap-1 px-3 pt-3 sm:px-4">
      <Skeleton className="mx-2 mb-2 h-3 w-20" />
      {Array.from({ length: 8 }, (_, index) => (
        <div key={index} className="flex gap-3 rounded-2xl px-3 py-3.5">
          <Skeleton className="mt-1.5 size-4.5 rounded-md" />
          <div className="flex flex-1 flex-col gap-2">
            <div className="flex items-center gap-2.5">
              <Skeleton className="size-8 rounded-full" />
              <Skeleton className="h-3.5 w-2/5" />
              <Skeleton className="ms-auto h-3 w-12" />
            </div>
            <Skeleton className="h-3.5 w-4/5" />
            <Skeleton className="h-3 w-3/5" />
          </div>
        </div>
      ))}
    </div>
  );
}

function ListState({
  icon: Icon,
  title,
  body,
  action,
}: {
  icon: typeof Inbox;
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-6 py-20 text-center">
      <span className="flex size-14 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
        <Icon className="size-6" aria-hidden="true" />
      </span>
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="max-w-xs text-sm text-muted-foreground">{body}</p>
      {action}
    </div>
  );
}

export function DraftListPane({
  title,
  scopeLabel,
  drafts,
  status,
  onRetry,
  onOpenDraft,
}: {
  title: string;
  scopeLabel: string;
  drafts: DraftListItem[];
  status: ListStatus;
  onRetry: () => void;
  onOpenDraft: (draftId: string) => void;
}) {
  const t = useTranslations("mail.drafts");
  const tList = useTranslations("mail.list");
  const { listTime } = useMailDates();
  return (
    <section
      aria-labelledby="mailbox-title"
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <header className="flex shrink-0 flex-col gap-2 px-4 pt-3 pb-3 sm:px-6">
        <h1 id="mailbox-title" className="sr-only">
          {title}
        </h1>
        <span className="inline-flex h-7 w-fit items-center rounded-full bg-muted px-3 text-xs font-medium text-muted-foreground">
          {scopeLabel}
        </span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto pb-24 md:pb-4" aria-busy={status === "loading"}>
        {status === "loading" ? (
          <ListSkeleton />
        ) : status === "error" ? (
          <ListState
            icon={RefreshCw}
            title={tList("degradedTitle")}
            body={tList("degradedBody")}
            action={
              <Button variant="outline" onClick={onRetry}>
                {tList("retry")}
              </Button>
            }
          />
        ) : drafts.length === 0 ? (
          <ListState icon={FilePenLine} title={t("emptyTitle")} body={t("emptyBody")} />
        ) : (
          <ul className="flex flex-col gap-px px-2 sm:px-3">
            {drafts.map((draft) => {
              const to = draft.recipients
                .filter((recipient) => recipient.type === "TO")
                .map((recipient) => recipient.address)
                .join(", ");
              return (
                <li key={draft.id}>
                  <Link
                    href={`/compose?draft=${encodeURIComponent(draft.id)}`}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
                      event.preventDefault();
                      onOpenDraft(draft.id);
                    }}
                    className="flex flex-col gap-1 rounded-2xl px-4 py-(--mail-row-py) outline-none transition-colors duration-(--motion-fast) hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="flex items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate text-body font-semibold text-destructive">
                        {t("draft")}
                        <span className="text-foreground">
                          {" · "}
                          {to ? t("to", { recipients: to }) : t("noRecipient")}
                        </span>
                      </span>
                      <time dateTime={draft.updatedAt} className="shrink-0 text-xs text-muted-foreground">
                        {listTime(draft.updatedAt)}
                      </time>
                    </span>
                    <span className="truncate text-body">
                      {draft.subject?.trim() || t("noSubject")}
                    </span>
                    <span className="line-clamp-1 text-sm text-muted-foreground">
                      {draft.textBody?.replace(/\s+/g, " ").trim() || t("noBody")}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
