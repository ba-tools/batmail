"use client";

import { memo, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Archive, CircleAlert, Inbox, Paperclip, Star, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { useMailDates } from "@/components/mail/mail-format";
import { deliveryTone, deliveryWord } from "@/components/mail/mail-format";
import { mailboxDisplayName } from "@/modules/mailbox/domain/mailbox-address";
import type { MailListItem } from "@/components/mail/types";
import { SenderAvatar } from "@/components/mail/sender-avatar";

const LONG_PRESS_MS = 500;
/** A finger moving this far sideways, more than down, is a swipe. */
const SWIPE_START_PX = 12;
/** Let go past this much of the row's width to act. */
const SWIPE_ACT_FRACTION = 0.35;
const SWIPE_ACT_MAX_PX = 140;

export type SwipeAction = "archive" | "trash";

/** What a swipe does with this row: Archive (or back to the Inbox) and Trash, never more. */
export function swipeActions(item: Pick<MailListItem, "folder" | "readOnly">) {
  if (item.readOnly) return { archive: null, trash: false };
  return {
    archive:
      item.folder === "INBOX" ? ("archive" as const) : item.folder === "ARCHIVE" ? ("moveToInbox" as const) : null,
    trash: item.folder !== "TRASH",
  };
}

export const MessageRow = memo(function MessageRow({
  item,
  href,
  selected,
  active,
  opened,
  selectionMode,
  showAddress,
  onOpen,
  onToggle,
  onFocusRow,
  onToggleStar,
  onSwipe,
}: {
  item: MailListItem;
  href: string;
  selected: boolean;
  /** The keyboard cursor. */
  active: boolean;
  /** Shown in the reading pane. */
  opened: boolean;
  /** Touch selection mode: taps select instead of opening. */
  selectionMode: boolean;
  showAddress: boolean;
  onOpen: (item: MailListItem) => void;
  onToggle: (item: MailListItem, selected: boolean) => void;
  onFocusRow: (item: MailListItem) => void;
  onToggleStar: (item: MailListItem) => void;
  /** Phones and tablets: a sideways swipe archives or moves to Trash. */
  onSwipe?: (item: MailListItem, action: SwipeAction) => void;
}) {
  const t = useTranslations("mail.row");
  const tList = useTranslations("mail.list");
  const [swipeX, setSwipeX] = useState(0);
  const [swipeRtl, setSwipeRtl] = useState(false);
  const swipe = useRef<{
    id: number;
    x: number;
    y: number;
    mode: "pending" | "swiping" | "scrolling";
    rtl: boolean;
    width: number;
  } | null>(null);
  const swiped = useRef(false);
  const allowed = swipeActions(item);
  const canSwipe = Boolean(onSwipe) && !selectionMode && (allowed.archive !== null || allowed.trash);
  const { listTime } = useMailDates();
  const pressTimer = useRef<number | undefined>(undefined);
  const longPressed = useRef(false);
  const unread = !item.isRead;
  const person =
    item.direction === "outbound"
      ? t("to", {
          name: item.toAddresses[0]
            ? mailboxDisplayName(item.toAddresses[0])
            : t("noRecipient"),
        })
      : mailboxDisplayName(item.fromAddress);
  // A conversation names everyone in it, once someone else has written.
  const talk = item.conversation;
  const names =
    talk && talk.count > 1 && talk.people.some((entry) => !entry.you)
      ? talk.people.map((entry) => (entry.you ? t("you") : mailboxDisplayName(entry.address))).join(", ")
      : person;
  const subject = item.subject?.trim() || t("noSubject");
  // Sent mail shows who it went to.
  const avatarFor = item.direction === "outbound" ? (item.toAddresses[0] ?? item.fromAddress) : item.fromAddress;
  const failed =
    item.direction === "outbound" &&
    item.delivery &&
    deliveryTone(deliveryWord(item.delivery.status)) === "bad";

  function cancelPress() {
    window.clearTimeout(pressTimer.current);
  }

  /** The logical way the finger moved: toward the end of the line archives, toward the start trashes. */
  function swipeKind(offset: number, rtl: boolean): SwipeAction | null {
    const towardEnd = rtl ? offset < 0 : offset > 0;
    if (towardEnd) return allowed.archive ? "archive" : null;
    return allowed.trash ? "trash" : null;
  }

  function endSwipe(act: boolean) {
    const state = swipe.current;
    swipe.current = null;
    if (!state || state.mode !== "swiping") return;
    const offset = swipeX;
    setSwipeX(0);
    const threshold = Math.min(SWIPE_ACT_MAX_PX, state.width * SWIPE_ACT_FRACTION);
    const kind = swipeKind(offset, state.rtl);
    if (act && kind && Math.abs(offset) >= threshold) {
      navigator.vibrate?.(10);
      onSwipe?.(item, kind);
    }
  }

  const revealed = swipeX === 0 ? null : swipeKind(swipeX, swipeRtl);

  return (
    <li
      className="relative mx-2 overflow-hidden rounded-2xl scroll-mt-10 sm:mx-3"
      data-key={`${item.accountId}:${item.id}`}
      data-active={active || undefined}
      data-unread={unread || undefined}
    >
      {revealed && (
        <div
          aria-hidden="true"
          data-swipe={revealed}
          className={cn(
            "absolute inset-0 flex items-center gap-2 rounded-2xl px-5 text-sm font-semibold",
            revealed === "trash" ? "bg-destructive text-white dark:text-background" : "bg-primary text-primary-foreground",
            (swipeX > 0) !== swipeRtl ? "justify-start" : "justify-end",
          )}
        >
          {revealed === "trash" ? (
            <>
              <Trash2 className="size-5" />
              {tList("trash")}
            </>
          ) : allowed.archive === "moveToInbox" ? (
            <>
              <Inbox className="size-5" />
              {tList("moveToInbox")}
            </>
          ) : (
            <>
              <Archive className="size-5" />
              {tList("archive")}
            </>
          )}
        </div>
      )}
      <div
        className={cn(
          "group/row relative flex items-start rounded-2xl ps-1 pe-1",
          "transition-[background-color,box-shadow] duration-(--motion-fast) ease-(--ease-standard)",
          "hover:bg-muted/70",
          selected && "bg-accent hover:bg-accent",
          opened && "bg-muted hover:bg-muted",
          // While it moves, the row covers what the swipe shows behind it.
          swipeX !== 0 && "bg-background",
          active && !opened && "ring-1 ring-ring/60",
          canSwipe && "touch-pan-y",
          swipeX === 0 && "transition-[translate,background-color,box-shadow]",
        )}
        style={swipeX === 0 ? undefined : { translate: `${swipeX}px 0` }}
        data-swiping={swipeX !== 0 || undefined}
        onPointerDown={(event) => {
          if (!canSwipe || event.pointerType !== "touch") return;
          swiped.current = false;
          swipe.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            mode: "pending",
            rtl: getComputedStyle(event.currentTarget).direction === "rtl",
            width: event.currentTarget.getBoundingClientRect().width,
          };
        }}
        onPointerMove={(event) => {
          const state = swipe.current;
          if (!state || state.id !== event.pointerId) return;
          const dx = event.clientX - state.x;
          const dy = event.clientY - state.y;
          if (state.mode === "pending") {
            if (Math.abs(dy) > SWIPE_START_PX && Math.abs(dy) >= Math.abs(dx)) {
              state.mode = "scrolling";
              return;
            }
            if (Math.abs(dx) < SWIPE_START_PX || Math.abs(dx) < Math.abs(dy) * 1.5) return;
            state.mode = "swiping";
            swiped.current = true;
            setSwipeRtl(state.rtl);
            cancelPress();
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              // The pointer is already gone; the swipe ends on its own.
            }
          }
          if (state.mode !== "swiping") return;
          // Only a way that does something moves the row.
          setSwipeX(swipeKind(dx, state.rtl) ? dx : dx / 6);
        }}
        onPointerUp={() => endSwipe(true)}
        onPointerCancel={() => endSwipe(false)}
      >
      <label
        className="flex size-11 shrink-0 cursor-pointer items-center justify-center self-start mt-[calc(var(--mail-row-py)-0.375rem)]"
        data-touch-target="square"
      >
        <Checkbox
          checked={selected}
          // An archived message can't be changed, so it isn't selected.
          disabled={item.readOnly}
          onCheckedChange={(checked) => onToggle(item, checked === true)}
          aria-label={t("select", { subject })}
          className="size-[1.125rem] rounded-[0.3125rem]"
        />
      </label>
      <Link
        href={href}
        scroll={false}
        aria-current={opened ? "true" : undefined}
        className="flex min-w-0 flex-1 flex-col gap-1 rounded-xl py-(--mail-row-py) ps-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onFocus={() => onFocusRow(item)}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) {
            return;
          }
          event.preventDefault();
          // The end of a swipe isn't a tap.
          if (swiped.current) {
            swiped.current = false;
            return;
          }
          if (longPressed.current) {
            longPressed.current = false;
            return;
          }
          if (selectionMode) {
            onToggle(item, !selected);
            return;
          }
          onOpen(item);
        }}
        onPointerDown={(event) => {
          if (event.pointerType !== "touch") return;
          longPressed.current = false;
          cancelPress();
          pressTimer.current = window.setTimeout(() => {
            longPressed.current = true;
            onToggle(item, !selected);
            navigator.vibrate?.(10);
          }, LONG_PRESS_MS);
        }}
        onPointerUp={cancelPress}
        onPointerLeave={cancelPress}
        onPointerCancel={cancelPress}
        onContextMenu={(event) => {
          if (longPressed.current) event.preventDefault();
        }}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <SenderAvatar mailbox={avatarFor} className="size-8 text-xs" />
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span
              className={cn(
                "min-w-0 truncate text-body",
                unread ? "font-bold text-foreground" : "font-normal text-foreground",
              )}
              data-part="person"
            >
              {unread && <span className="sr-only">{t("unread")} </span>}
              {names}
            </span>
            {talk && talk.count > 1 && (
              <span className="shrink-0 text-[0.8125rem] text-muted-foreground tabular-nums" data-part="count">
                <span aria-hidden="true">{talk.count}</span>
                <span className="sr-only">{t("messages", { count: talk.count })}</span>
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 text-[0.8125rem] text-muted-foreground">
            {failed && (
              <CircleAlert
                className="size-3.5 text-destructive"
                aria-label={t("deliveryProblem")}
              />
            )}
            {item.hasAttachments && (
              <Paperclip className="size-3.5" aria-label={t("hasAttachments")} />
            )}
            <time
              dateTime={item.createdAt}
              className={cn("tabular-nums", unread && "font-semibold text-foreground")}
            >
              {listTime(item.createdAt)}
            </time>
          </span>
        </span>
        <span className="relative min-w-0">
          {unread && (
            <span
              aria-hidden="true"
              className="absolute -start-[1.875rem] top-1/2 size-2 -translate-y-1/2 rounded-full bg-brand"
            />
          )}
          <span
            className={cn(
              "block truncate text-body",
              unread ? "font-bold" : "font-normal text-foreground/90",
            )}
            data-part="subject"
          >
            {item.isStarred && <span className="sr-only">{t("starred")} </span>}
            {subject}
          </span>
        </span>
        <span className="line-clamp-1 text-sm text-muted-foreground">
          {item.preview ?? t("noPreview")}
        </span>
        {(item.labels.length > 0 || (showAddress && item.account)) && (
          <span className="mt-0.5 flex flex-wrap items-center gap-1.5">
            {showAddress && item.account && (
              <span className="truncate text-xs text-muted-foreground">
                {t("deliveredTo", { address: item.account.emailAddress })}
              </span>
            )}
            {item.labels.slice(0, 3).map((label) => (
              <Badge key={label} variant="secondary" className="h-5 rounded-md px-1.5 text-[0.7rem] font-medium">
                {label}
              </Badge>
            ))}
            {item.labels.length > 3 && (
              <span className="text-xs text-muted-foreground">
                {t("moreLabels", { count: item.labels.length - 3 })}
              </span>
            )}
          </span>
        )}
      </Link>
      <button
        type="button"
        // An archived message can't be changed.
        disabled={item.readOnly}
        aria-pressed={item.isStarred}
        aria-label={item.isStarred ? t("unstar", { subject }) : t("star", { subject })}
        onClick={() => onToggleStar(item)}
        data-touch-target="square"
        className={cn(
          "flex size-11 shrink-0 items-center justify-center self-end rounded-xl text-muted-foreground outline-none",
          "transition-[color,opacity,scale] duration-(--motion-fast) ease-(--ease-standard) active:scale-90",
          "hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40",
          item.isStarred && "text-star hover:text-star",
          !item.isStarred && !item.readOnly && "md:opacity-0 md:group-hover/row:opacity-100 md:focus-visible:opacity-100",
        )}
      >
        <Star className={cn("size-4", item.isStarred && "fill-current")} aria-hidden="true" />
      </button>
      </div>
    </li>
  );
});
