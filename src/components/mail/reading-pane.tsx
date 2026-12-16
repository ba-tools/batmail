"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  Archive,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  FileCode2,
  Forward,
  Inbox,
  Mail,
  MailX,
  MoreHorizontal,
  RefreshCw,
  Reply,
  ReplyAll,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Star,
  StarOff,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { IconAction } from "@/components/mail/message-list-pane";
import { LabelMenu } from "@/components/mail/label-menu";
import { MessageView } from "@/components/mail/message-view";
import { mailApi } from "@/components/mail/mail-api";
import { useMailDates } from "@/components/mail/mail-format";
import type { OpenMessage } from "@/components/mail/mailbox-scope";
import { canChange, replyParent, type MailRow } from "@/components/mail/conversation";
import type { MessageDetail, ThreadEntry } from "@/components/mail/types";
import { useMessageDetail } from "@/components/mail/use-message-detail";
import { useMailboxData } from "@/components/mail/mailbox-data";
import { mailboxDisplayName, parseMailbox } from "@/modules/mailbox/domain/mailbox-address";
import { SenderAvatar } from "@/components/mail/sender-avatar";
import { BrandMark } from "@/components/brand/logo";
import { cn } from "@/lib/utils";

type Detail = ReturnType<typeof useMessageDetail>;

/** What can be done to one message of a conversation. */
export type MessageChange =
  | "star"
  | "unstar"
  | "markUnread"
  | "archive"
  | "moveToInbox"
  | "delete"
  | "restore";

/** The toolbar's actions cover the open conversation as the folder holds it. */
export type PaneActions = {
  back: () => void;
  reply: () => void;
  replyAll: () => void;
  forward: () => void;
  trash: () => void;
  restore: () => void;
  purge: () => void;
  markUnread: () => void;
  label: (label: string, add: boolean) => void;
  archive: () => void;
  moveToInbox: () => void;
  reportSpam: () => void;
  notSpam: () => void;
  star: () => void;
  respond: (mode: "reply" | "replyAll" | "forward", message: MessageDetail) => void;
  changeOne: (action: MessageChange, message: MessageDetail) => void;
};

export type PanePosition = {
  index: number;
  total: number;
  capped: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  previous: () => void;
  next: () => void;
};

export function ReadingPane({
  open,
  detail,
  row,
  labels,
  isOwner,
  actions,
  position = null,
}: {
  open: OpenMessage | null;
  detail: Detail;
  /** What the toolbar acts on: the open message, or its conversation here. */
  row: MailRow | null;
  labels: string[];
  isOwner: boolean;
  actions: PaneActions;
  /** Where the open message sits in the list, for "3 of 120" and the arrows. */
  position?: PanePosition | null;
}) {
  const t = useTranslations("mail.pane");

  if (!open) {
    return (
      <div className="hidden h-full flex-col items-center justify-center gap-4 p-8 text-center md:flex">
        <span className="flex size-16 items-center justify-center rounded-3xl bg-muted animate-area-in">
          <BrandMark className="size-9 opacity-80 grayscale" />
        </span>
        <p className="max-w-56 text-sm text-muted-foreground">{t("nothingOpen")}</p>
      </div>
    );
  }

  const message = detail.data;
  return (
    <section
      aria-label={t("label")}
      // Sized by the pane's own width, which the list beside it shares.
      className="@container flex h-full min-h-0 flex-col"
    >
      <Toolbar
        message={message}
        row={row}
        labels={labels}
        isOwner={isOwner}
        actions={actions}
        position={position}
      />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div key={`${open.accountId}:${open.messageId}`} className="flex min-h-full flex-col animate-pane-in">
          {detail.status === "loading" || detail.status === "idle" ? (
            <PaneSkeleton />
          ) : detail.status === "missing" ? (
            <PaneState
              title={t("missingTitle")}
              body={t("missingBody")}
              action={
                <Button variant="outline" onClick={actions.back}>
                  {t("backToList")}
                </Button>
              }
            />
          ) : detail.status === "error" || !message ? (
            <PaneState
              title={t("errorTitle")}
              body={t("errorBody")}
              action={
                <Button variant="outline" onClick={detail.reload}>
                  <RefreshCw />
                  {t("retry")}
                </Button>
              }
            />
          ) : (
            <Conversation message={message} row={row ?? message} detail={detail} actions={actions} />
          )}
        </div>
      </div>
    </section>
  );
}

function Toolbar({
  message,
  row,
  labels,
  isOwner,
  actions,
  position,
}: {
  message: MessageDetail | null;
  row: MailRow | null;
  labels: string[];
  isOwner: boolean;
  actions: PaneActions;
  position: PanePosition | null;
}) {
  const t = useTranslations("mail.pane");
  const ready = Boolean(message);
  const inTrash = row?.folder === "TRASH";
  const canArchive = row !== null && canChange("archive", row);
  // An archived mailbox's mail is only read.
  const readOnly = Boolean(message?.readOnly);

  return (
    <div
      role="toolbar"
      aria-label={t("actions")}
      className="flex h-14 shrink-0 items-center gap-0.5 px-2 @lg:px-4"
    >
      <IconAction label={t("back")} onClick={actions.back}>
        <ArrowLeft className="rtl:rotate-180" />
      </IconAction>
      {position && (
        <div className="hidden items-center gap-0.5 @sm:flex">
          <span className="hidden px-1.5 text-sm whitespace-nowrap text-muted-foreground tabular-nums @xl:inline" aria-live="polite">
            {position.capped
              ? t("positionCapped", { index: position.index, total: position.total })
              : t("position", { index: position.index, total: position.total })}
          </span>
          <IconAction label={t("previous")} disabled={!position.hasPrevious} onClick={position.previous}>
            <ChevronLeft className="rtl:rotate-180" />
          </IconAction>
          <IconAction label={t("next")} disabled={!position.hasNext} onClick={position.next}>
            <ChevronRight className="rtl:rotate-180" />
          </IconAction>
        </div>
      )}
      <div className="min-w-2 flex-1" />
      {readOnly ? (
        <p className="ms-2 min-w-0 truncate text-sm text-muted-foreground" role="note">
          {t("readOnly")}
        </p>
      ) : (
        <>
          <IconAction
            label={row?.isStarred ? t("unstar") : t("star")}
            aria-pressed={Boolean(row?.isStarred)}
            disabled={!ready}
            onClick={actions.star}
            className={row?.isStarred ? "text-star hover:text-star" : undefined}
          >
            <Star className={row?.isStarred ? "fill-current" : undefined} />
          </IconAction>
          {canArchive && (
            <IconAction label={t("archive")} disabled={!ready} onClick={actions.archive}>
              <Archive />
            </IconAction>
          )}
          {row && !canArchive && canChange("moveToInbox", row) && (
            <IconAction label={t("moveToInbox")} disabled={!ready} onClick={actions.moveToInbox}>
              <Inbox />
            </IconAction>
          )}
          {row?.folder === "SPAM" ? (
            <IconAction label={t("notSpam")} disabled={!ready} onClick={actions.notSpam}>
              <ShieldCheck />
            </IconAction>
          ) : row && canChange("spam", row) ? (
            <IconAction label={t("reportSpam")} disabled={!ready} onClick={actions.reportSpam}>
              <ShieldAlert />
            </IconAction>
          ) : null}
          {inTrash ? (
            <>
              <IconAction label={t("restore")} disabled={!ready} onClick={actions.restore}>
                <RotateCcw />
              </IconAction>
              {isOwner && (
                <IconAction
                  label={t("deleteForever")}
                  disabled={!ready}
                  onClick={actions.purge}
                  className="text-destructive hover:text-destructive"
                >
                  <MailX />
                </IconAction>
              )}
            </>
          ) : (
            <IconAction label={t("trash")} disabled={!ready} onClick={actions.trash}>
              <Trash2 />
            </IconAction>
          )}
          <LabelMenu
            labels={labels}
            applied={new Set(row?.labels ?? [])}
            disabled={!ready}
            onChange={actions.label}
          />
        </>
      )}
      {/* In a conversation, each message has a menu of its own. */}
      {!(message && message.thread.length > 1) && <MoreMenu message={message} />}
    </div>
  );
}

function MoreMenu({ message }: { message: MessageDetail | null }) {
  const t = useTranslations("mail.pane");
  const [originalOpen, setOriginalOpen] = useState(false);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            disabled={!message}
            aria-label={t("more")}
            className="rounded-full text-muted-foreground hover:text-foreground"
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setOriginalOpen(true)}>
            <FileCode2 />
            {t("showOriginal")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {message && (
        <ShowOriginalDialog message={message} open={originalOpen} onOpenChange={setOriginalOpen} />
      )}
    </>
  );
}

/** What can be done to one message of a conversation, and only that one. */
function MessageMenu({ message, actions }: { message: MessageDetail; actions: PaneActions }) {
  const t = useTranslations("mail.pane");
  const [originalOpen, setOriginalOpen] = useState(false);
  const inbound = message.direction === "inbound";
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t("messageActions", { name: mailboxDisplayName(message.fromAddress) })}
            className="-me-2 -mt-1 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-48">
          {!message.readOnly && (
            <>
              {inbound && (
                <>
                  <DropdownMenuItem onSelect={() => actions.respond("reply", message)}>
                    <Reply />
                    {t("reply")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => actions.respond("replyAll", message)}>
                    <ReplyAll />
                    {t("replyAll")}
                  </DropdownMenuItem>
                </>
              )}
              <DropdownMenuItem onSelect={() => actions.respond("forward", message)}>
                <Forward />
                {t("forward")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => actions.changeOne(message.isStarred ? "unstar" : "star", message)}
              >
                {message.isStarred ? <StarOff /> : <Star />}
                {message.isStarred ? t("unstar") : t("star")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => actions.changeOne("markUnread", message)}>
                <Mail />
                {t("markUnread")}
              </DropdownMenuItem>
              {message.folder === "INBOX" && (
                <DropdownMenuItem onSelect={() => actions.changeOne("archive", message)}>
                  <Archive />
                  {t("archive")}
                </DropdownMenuItem>
              )}
              {message.folder === "ARCHIVE" && (
                <DropdownMenuItem onSelect={() => actions.changeOne("moveToInbox", message)}>
                  <Inbox />
                  {t("moveToInbox")}
                </DropdownMenuItem>
              )}
              {message.folder === "TRASH" ? (
                <DropdownMenuItem onSelect={() => actions.changeOne("restore", message)}>
                  <RotateCcw />
                  {t("restore")}
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem onSelect={() => actions.changeOne("delete", message)}>
                  <Trash2 />
                  {t("trash")}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem onSelect={() => setOriginalOpen(true)}>
            <FileCode2 />
            {t("showOriginal")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ShowOriginalDialog message={message} open={originalOpen} onOpenChange={setOriginalOpen} />
    </>
  );
}

/** Earlier messages next to the open one before the rest fold away. */
const EARLIER_SHOWN = 2;

function Conversation({
  message,
  row,
  detail,
  actions,
}: {
  message: MessageDetail;
  row: MailRow;
  detail: Detail;
  actions: PaneActions;
}) {
  const t = useTranslations("mail.pane");
  const [trusting, setTrusting] = useState(false);
  // Opening a conversation reads all of it; what was new then stays marked
  // here, so nothing that came in goes unnoticed.
  const [newOnOpen] = useState(
    () => new Set(message.thread.filter((entry) => !entry.isRead).map((entry) => entry.id)),
  );
  const [showAll, setShowAll] = useState(false);
  const others = message.thread.filter((entry) => !entry.isCurrent);
  const currentIndex = message.thread.findIndex((entry) => entry.isCurrent);
  const before = message.thread.slice(0, Math.max(0, currentIndex)).filter((entry) => !entry.isCurrent);
  const after = message.thread.slice(currentIndex + 1);
  // A long history folds, but never over something new.
  const firstNew = before.findIndex((entry) => newOnOpen.has(entry.id));
  const fold = Math.min(before.length - EARLIER_SHOWN, firstNew === -1 ? before.length : firstNew);
  const folded = showAll || fold < 2 ? 0 : fold;
  const parent = replyParent(message);
  const sender = parent ? parseMailbox(parent.fromAddress) : null;

  async function trustSender() {
    setTrusting(true);
    try {
      await mailApi.trustSender(message.id, message.accountId);
      detail.patch((data) => ({ ...data, senderTrusted: true }));
      detail.loadRemoteContent();
      toast.success(t("senderTrusted"));
    } catch {
      toast.error(t("senderTrustFailed"));
    } finally {
      setTrusting(false);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-5 px-4 pt-2 pb-6 @lg:px-8">
      <header className="flex flex-col gap-2.5">
        <h2
          className="text-title font-semibold break-words outline-none @xl:text-display"
          tabIndex={-1}
          data-autofocus
        >
          {message.subject?.trim() || t("noSubject")}
        </h2>
        {(row.labels.length > 0 || others.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {row.labels.map((label) => (
              <Badge key={label} variant="secondary" className="rounded-md">
                {label}
              </Badge>
            ))}
            {others.length > 0 && (
              <span className="text-xs font-medium text-muted-foreground">
                {t("threadCount", { count: message.thread.length })}
              </span>
            )}
          </div>
        )}
        {detail.fromOfflineCopy && (
          <p className="text-xs text-muted-foreground">{t("offlineCopy")}</p>
        )}
      </header>
      {before.length > 0 && (
        <div className="flex flex-col gap-2">
          {folded > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="self-start rounded-full text-muted-foreground"
              onClick={() => setShowAll(true)}
            >
              <ChevronsUpDown />
              {t("showEarlier", { count: folded })}
            </Button>
          )}
          <ol className="flex flex-col gap-2" aria-label={t("earlier")}>
            {before.slice(folded).map((entry) => (
              <li key={`${entry.accountId}:${entry.id}`}>
                <ThreadEntryItem entry={entry} isNew={newOnOpen.has(entry.id)} actions={actions} />
              </li>
            ))}
          </ol>
        </div>
      )}
      <MessageView
        message={message}
        remoteContentLoaded={detail.remoteContent}
        onLoadRemoteContent={detail.loadRemoteContent}
        onTrustSender={() => void trustSender()}
        trusting={trusting}
        fill={others.length === 0}
        menu={others.length > 0 ? <MessageMenu message={message} actions={actions} /> : undefined}
      />
      {after.length > 0 && (
        <ol className="flex flex-col gap-2" aria-label={t("later")}>
          {after.map((entry) => (
            <li key={`${entry.accountId}:${entry.id}`}>
              <ThreadEntryItem entry={entry} isNew={newOnOpen.has(entry.id)} actions={actions} />
            </li>
          ))}
        </ol>
      )}
      {!message.readOnly && (
        <footer className="mt-auto flex flex-col gap-3 pt-2">
          {sender && (
            <button
              type="button"
              onClick={actions.reply}
              className="flex min-h-12 w-full items-center gap-3 rounded-2xl border bg-background px-4 text-start text-sm text-muted-foreground shadow-raised transition-[border-color,box-shadow,color] duration-(--motion-fast) ease-(--ease-standard) hover:border-border-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <Reply className="size-icon-sm shrink-0" aria-hidden="true" />
              <span className="truncate">{t("quickReply", { name: sender.name ?? sender.address })}</span>
            </button>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {sender && (
              <>
                <Button variant="outline" className="rounded-full" onClick={actions.reply}>
                  <Reply />
                  {t("reply")}
                </Button>
                <Button variant="outline" className="rounded-full" onClick={actions.replyAll}>
                  <ReplyAll />
                  {t("replyAll")}
                </Button>
              </>
            )}
            <Button variant="outline" className="rounded-full" onClick={actions.forward}>
              <Forward />
              {t("forward")}
            </Button>
            <Button variant="ghost" className="rounded-full text-muted-foreground" onClick={actions.markUnread}>
              <Mail />
              {t("markUnread")}
            </Button>
          </div>
        </footer>
      )}
    </div>
  );
}

/** A collapsed message in the thread. Expanding it loads (and reads) it. */
function ThreadEntryItem({
  entry,
  isNew,
  actions,
}: {
  entry: ThreadEntry;
  /** It was unread as the conversation opened. */
  isNew: boolean;
  actions: PaneActions;
}) {
  const t = useTranslations("mail.pane");
  const tRow = useTranslations("mail.row");
  const { listTime } = useMailDates();
  const [expanded, setExpanded] = useState(false);
  const [seen, setSeen] = useState(false);
  const unread = !entry.isRead || (isNew && !seen);
  const { revision } = useMailboxData();
  const detail = useMessageDetail(
    expanded ? { messageId: entry.id, accountId: entry.accountId } : null,
    revision,
  );
  const [trusting, setTrusting] = useState(false);

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => {
          setExpanded(true);
          setSeen(true);
        }}
        aria-expanded={false}
        className="flex w-full items-center gap-3 rounded-2xl border px-3.5 py-3 text-start transition-colors duration-(--motion-fast) hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <SenderAvatar mailbox={entry.fromAddress} className="size-8 text-xs" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cn("truncate text-sm", unread ? "font-bold" : "font-medium")}>
            {unread && <span className="sr-only">{tRow("unread")} </span>}
            {entry.direction === "outbound" ? t("you") : mailboxDisplayName(entry.fromAddress)}
          </span>
          <span className="truncate text-sm text-muted-foreground">
            {entry.preview ?? t("noPreview")}
          </span>
        </span>
        <time dateTime={entry.createdAt} className="shrink-0 text-xs text-muted-foreground">
          {listTime(entry.createdAt)}
        </time>
      </button>
    );
  }

  const message = detail.data;
  return (
    <div className="rounded-2xl border p-4 animate-swap-in">
      <div className="mb-2 flex justify-end">
        <Button variant="ghost" size="sm" onClick={() => setExpanded(false)} aria-expanded>
          {t("collapse")}
        </Button>
      </div>
      {detail.status === "ready" && message ? (
        <MessageView
          message={message}
          remoteContentLoaded={detail.remoteContent}
          onLoadRemoteContent={detail.loadRemoteContent}
          onTrustSender={async () => {
            setTrusting(true);
            try {
              await mailApi.trustSender(message.id, message.accountId);
              detail.loadRemoteContent();
              toast.success(t("senderTrusted"));
            } catch {
              toast.error(t("senderTrustFailed"));
            } finally {
              setTrusting(false);
            }
          }}
          trusting={trusting}
          fill={false}
          menu={<MessageMenu message={message} actions={actions} />}
        />
      ) : detail.status === "error" || detail.status === "missing" ? (
        <p className="text-sm text-muted-foreground">{t("errorTitle")}</p>
      ) : (
        <PaneSkeleton compact />
      )}
    </div>
  );
}

function ShowOriginalDialog({
  message,
  open,
  onOpenChange,
}: {
  message: MessageDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("mail.original");
  const rows: Array<[string, string]> = [
    ["Message-ID", message.rfcMessageId ?? t("notSupplied")],
    ["In-Reply-To", message.inReplyTo ?? t("notSupplied")],
    ["References", message.references.join(" ") || t("notSupplied")],
    ...Object.entries(message.headers ?? {}).map(
      ([name, value]): [string, string] => [
        name,
        typeof value === "string" ? value : JSON.stringify(value),
      ],
    ),
  ];
  const text = rows.map(([name, value]) => `${name}: ${value}`).join("\n");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        <pre
          className="max-h-[60dvh] overflow-auto rounded-xl bg-muted p-3 font-mono text-xs break-all whitespace-pre-wrap"
          tabIndex={0}
          aria-label={t("headers")}
        >
          {text}
        </pre>
        <div className="flex flex-wrap justify-end gap-2">
          {message.hasOriginal && (
            <Button variant="outline" asChild>
              <a href={`/api/emails/${encodeURIComponent(message.id)}/original`} download>
                {t("download")}
              </a>
            </Button>
          )}
          <Button
            variant="outline"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(text);
                toast.success(t("copied"));
              } catch {
                toast.error(t("copyFailed"));
              }
            }}
          >
            {t("copy")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PaneSkeleton({ compact = false }: { compact?: boolean }) {
  const t = useTranslations("mail.pane");
  return (
    <div role="status" aria-label={t("loading")} className="flex flex-col gap-5 px-4 py-4 sm:px-8">
      {!compact && <Skeleton className="h-8 w-2/3" />}
      <div className="flex items-center gap-3">
        <Skeleton className="size-11 rounded-full" />
        <div className="flex flex-1 flex-col gap-2">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      </div>
      <Skeleton className={cn("rounded-xl", compact ? "h-24" : "h-64")} />
    </div>
  );
}

function PaneState({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="max-w-sm text-sm text-muted-foreground">{body}</p>
      {action}
    </div>
  );
}

export type { Detail as MessageDetailState };
