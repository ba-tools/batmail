"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  ChevronDown,
  Download,
  FileText,
  ImageOff,
  Paperclip,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  Clock,
  TriangleAlert,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  deliveryTone,
  deliveryWord,
  useByteSize,
  useMailDates,
} from "@/components/mail/mail-format";
import type { AttachmentInfo, MessageDetail } from "@/components/mail/types";
import { mailboxDisplayName, parseMailbox } from "@/modules/mailbox/domain/mailbox-address";
import { SenderAvatar } from "@/components/mail/sender-avatar";
import { frameHeight, measurableCopy } from "@/components/mail/frame-height";

/** One fully shown message: header, safety bars, body and attachments. */
export function MessageView({
  message,
  remoteContentLoaded,
  onLoadRemoteContent,
  onTrustSender,
  trusting,
  fill,
  menu,
}: {
  message: MessageDetail;
  remoteContentLoaded: boolean;
  onLoadRemoteContent: () => void;
  onTrustSender: () => void;
  trusting: boolean;
  /** The only expanded message: its body takes the remaining height. */
  fill: boolean;
  /** Actions for this message alone, in a conversation of several. */
  menu?: React.ReactNode;
}) {
  const t = useTranslations("mail.message");
  const [plainText, setPlainText] = useState(!message.htmlBody);
  const sender = parseMailbox(message.fromAddress);
  const showRemoteBar = message.remoteContentBlocked && !remoteContentLoaded;

  return (
    <article className="flex flex-col gap-4" aria-label={t("messageFrom", { name: sender.name ?? sender.address })}>
      <MessageHeader message={message} menu={menu} />
      {message.direction === "outbound" && message.delivery && (
        <DeliveryLine status={message.delivery.status} />
      )}
      {message.folder === "SPAM" && <SpamNote spam={message.spam} />}
      {showRemoteBar && (
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-muted px-3.5 py-2.5 text-sm"
          role="note"
        >
          <ImageOff className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-[12rem] flex-1">
            <span className="font-medium">{t("remoteBlocked")}</span>{" "}
            <span className="text-muted-foreground">{t("remoteBlockedWhy")}</span>
          </span>
          <span className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={onLoadRemoteContent}>
              {t("loadRemote")}
            </Button>
            {message.canTrustSender && message.direction === "inbound" && (
              <Button size="sm" variant="ghost" disabled={trusting} onClick={onTrustSender}>
                {t("alwaysLoad")}
              </Button>
            )}
          </span>
        </div>
      )}
      {message.htmlBody && (
        <ToggleGroup
          type="single"
          size="sm"
          variant="outline"
          value={plainText ? "text" : "html"}
          onValueChange={(value) => {
            if (value) setPlainText(value === "text");
          }}
          aria-label={t("bodyView")}
          className="self-start"
        >
          <ToggleGroupItem value="html">{t("formatted")}</ToggleGroupItem>
          <ToggleGroupItem value="text">{t("plainText")}</ToggleGroupItem>
        </ToggleGroup>
      )}
      <section aria-label={t("content")} className={cn(fill && "flex min-h-0 flex-1 flex-col")}>
        {!plainText && message.htmlBody ? (
          <MailFrame
            // A new frame when remote content loads, so nothing from the
            // blocked version lingers.
            key={remoteContentLoaded || message.senderTrusted ? "remote" : "blocked"}
            html={message.htmlBody}
            title={t("frameTitle")}
            fill={fill}
          />
        ) : message.textBody ? (
          <pre className="font-sans text-body leading-relaxed break-words whitespace-pre-wrap">
            {message.textBody}
          </pre>
        ) : (
          <p className="text-sm text-muted-foreground italic">{t("emptyBody")}</p>
        )}
      </section>
      {message.attachments.length > 0 && (
        <AttachmentList attachments={message.attachments} />
      )}
    </article>
  );
}

/**
 * The mail's HTML, as tall as its content (within the space it may take),
 * so a short message leaves its attachments and the reply buttons in view.
 * A longer one scrolls inside the frame, as before.
 */
function MailFrame({ html, title, fill }: { html: string; title: string; fill: boolean }) {
  const copy = measurableCopy(html);
  const measureRef = useRef<HTMLIFrameElement>(null);
  const [contentPx, setContentPx] = useState<number | null>(null);

  const measure = useCallback(() => {
    // Before the copy has loaded its document has no root element yet.
    const height = measureRef.current?.contentDocument?.documentElement?.scrollHeight;
    if (height) setContentPx(height);
  }, []);

  // The copy reflows with the pane's width.
  useEffect(() => {
    const frame = measureRef.current;
    if (!frame || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(frame);
    return () => observer.disconnect();
  }, [measure]);

  return (
    <div className={cn("relative", fill && "flex min-h-0 flex-1 flex-col")}>
      <iframe
        srcDoc={html}
        sandbox="allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        title={title}
        style={contentPx === null ? undefined : { height: frameHeight(contentPx, fill) }}
        className={cn(
          // Mail is written for a white page, in either theme.
          "w-full rounded-xl bg-white ring-1 ring-border",
          contentPx === null && (fill ? "h-[max(24rem,calc(100dvh-22rem))]" : "h-96"),
        )}
      />
      {copy && (
        // Loads nothing and runs nothing (see frame-height.ts); never seen
        // or reached by keyboard. Zero tall, so it reports its content's height.
        <iframe
          ref={measureRef}
          srcDoc={copy}
          sandbox="allow-same-origin"
          aria-hidden="true"
          tabIndex={-1}
          onLoad={measure}
          className="pointer-events-none invisible absolute inset-x-0 top-0 h-0 w-full border-0"
        />
      )}
    </div>
  );
}

function MessageHeader({ message, menu }: { message: MessageDetail; menu?: React.ReactNode }) {
  const t = useTranslations("mail.message");
  const { fullTime, relativeTime } = useMailDates();
  const sender = parseMailbox(message.fromAddress);
  const recipients = [...message.toAddresses, ...message.ccAddresses];
  const deliveredTo = message.account?.emailAddress;

  return (
    <Collapsible>
      <div className="flex items-start gap-3">
        <SenderAvatar mailbox={message.fromAddress} className="size-11 text-sm" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-body font-semibold">{sender.name ?? sender.address}</span>
            {sender.name && (
              <span className="truncate text-sm text-muted-foreground">
                {sender.address}
              </span>
            )}
          </div>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="group/recipients flex max-w-full items-center gap-1 self-start rounded text-start text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <span className="truncate">
                {t("toList", {
                  recipients:
                    recipients.map(mailboxDisplayName).join(", ") || t("noRecipients"),
                })}
              </span>
              <ChevronDown
                className="size-3.5 shrink-0 transition-transform group-data-[state=open]/recipients:rotate-180"
                aria-hidden="true"
              />
              <span className="sr-only">{t("showDetails")}</span>
            </button>
          </CollapsibleTrigger>
          {deliveredTo && message.direction === "inbound" && (
            <span className="text-xs text-muted-foreground">
              {t("deliveredTo", { address: deliveredTo })}
            </span>
          )}
          <time
            dateTime={message.createdAt}
            className="text-xs text-muted-foreground @lg:hidden"
          >
            {fullTime(message.createdAt)}
          </time>
        </div>
        <span className="hidden shrink-0 flex-col items-end gap-0.5 text-end @lg:flex">
          <time dateTime={message.createdAt} className="text-xs font-medium text-foreground/80">
            {fullTime(message.createdAt)}
          </time>
          <span className="text-xs text-muted-foreground">{relativeTime(message.createdAt)}</span>
        </span>
        {menu}
      </div>
      <CollapsibleContent>
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-xl bg-muted p-3.5 text-sm">
          <dt className="text-muted-foreground">{t("from")}</dt>
          <dd className="break-all">{message.fromAddress}</dd>
          <dt className="text-muted-foreground">{t("to")}</dt>
          <dd className="break-all">{message.toAddresses.join(", ") || t("noRecipients")}</dd>
          {message.ccAddresses.length > 0 && (
            <>
              <dt className="text-muted-foreground">{t("cc")}</dt>
              <dd className="break-all">{message.ccAddresses.join(", ")}</dd>
            </>
          )}
          {message.bccAddresses.length > 0 && (
            <>
              <dt className="text-muted-foreground">{t("bcc")}</dt>
              <dd className="break-all">{message.bccAddresses.join(", ")}</dd>
            </>
          )}
          {deliveredTo && (
            <>
              <dt className="text-muted-foreground">
                {message.direction === "inbound" ? t("deliveredToLabel") : t("sentFrom")}
              </dt>
              <dd className="break-all">{deliveredTo}</dd>
            </>
          )}
          <dt className="text-muted-foreground">{t("date")}</dt>
          <dd>{fullTime(message.createdAt)}</dd>
        </dl>
      </CollapsibleContent>
    </Collapsible>
  );
}

function DeliveryLine({ status }: { status: string }) {
  const t = useTranslations("mail.delivery");
  const word = deliveryWord(status);
  const tone = deliveryTone(word);
  return (
    <p className="flex items-center gap-2 text-sm" role="status">
      <Badge
        variant="outline"
        className={cn(
          tone === "good" && "border-success/40 text-success",
          tone === "warning" && "border-warning/40 text-warning",
          tone === "bad" && "border-destructive/40 text-destructive",
        )}
      >
        {t(`state.${word}`)}
      </Badge>
      <span className="text-muted-foreground">{t(`explain.${word}`)}</span>
    </p>
  );
}

/** Why this copy is in Spam, in plain words. */
const SPAM_REASON_KEYS = [
  "PROVIDER_SPAM",
  "PROVIDER_VIRUS",
  "UPSTREAM_SPAM_FLAG",
  "DMARC_FAIL",
  "SPF_FAIL",
  "SPF_SOFTFAIL",
  "DKIM_FAIL",
  "NOT_AUTHENTICATED",
  "NAME_HAS_OTHER_ADDRESS",
  "BRAND_IMPERSONATION",
  "REPLY_TO_ELSEWHERE",
  "DECEPTIVE_LINK",
  "IP_ADDRESS_LINK",
  "HTML_FORM",
  "CREDENTIAL_LURE",
  "MONEY_LURE",
  "URGENCY",
  "SHOUTING_SUBJECT",
  "MANY_EXCLAMATIONS",
  "RISKY_ATTACHMENT",
  "MACRO_ATTACHMENT",
  "NO_MESSAGE_ID",
  "NO_DATE",
  "SENDER_MARKED_SPAM",
  "DOMAIN_MARKED_SPAM",
] as const;
type SpamReasonKey = (typeof SPAM_REASON_KEYS)[number];
const isSpamReason = (value: string): value is SpamReasonKey =>
  (SPAM_REASON_KEYS as readonly string[]).includes(value);

function SpamNote({ spam }: { spam: MessageDetail["spam"] }) {
  const t = useTranslations("mail.message.spam");
  // Only what counted towards Spam, never what spoke for it.
  const reasons = (spam?.reasons ?? []).filter(isSpamReason);
  return (
    <div className="flex gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm" role="note">
      <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="font-medium">{t("title")}</p>
        {spam?.verdict === "SPAM" ? (
          <p>{t("marked")}</p>
        ) : reasons.length > 0 ? (
          <>
            <p>{t("why")}</p>
            <ul className="list-disc ps-5">
              {reasons.map((reason) => (
                <li key={reason}>{t(`reason.${reason}`)}</li>
              ))}
            </ul>
          </>
        ) : null}
        <p className="text-muted-foreground">{t("safety")}</p>
      </div>
    </div>
  );
}

const RISK_KEYS = [
  "EXECUTABLE",
  "SCRIPT",
  "MACROS",
  "DISK_IMAGE",
  "DOUBLE_EXTENSION",
  "HIDDEN_CHARACTERS",
  "ARCHIVE_CONTAINS_RISKY",
  "ARCHIVE_ENCRYPTED",
  "ARCHIVE_UNINSPECTABLE",
] as const;
type RiskKey = (typeof RISK_KEYS)[number];
const isRisk = (value: string): value is RiskKey => (RISK_KEYS as readonly string[]).includes(value);

function downloadHref(attachment: AttachmentInfo, riskAccepted: boolean) {
  const base = `/api/attachments/${encodeURIComponent(attachment.id)}`;
  return riskAccepted ? `${base}?risk=accepted` : base;
}

function AttachmentList({ attachments }: { attachments: AttachmentInfo[] }) {
  const t = useTranslations("mail.attachments");
  const size = useByteSize();
  const [confirming, setConfirming] = useState<AttachmentInfo | null>(null);
  const risks = (confirming?.riskReasons ?? []).filter(isRisk);
  return (
    <section aria-label={t("title")} className="flex flex-col gap-2">
      <h3 className="flex items-center gap-1.5 text-sm font-medium">
        <Paperclip className="size-4" aria-hidden="true" />
        {t("count", { count: attachments.length })}
      </h3>
      <ul className="grid gap-2 @lg:grid-cols-2">
        {attachments.map((attachment) => {
          const state = attachmentState(attachment);
          const details = [
            attachment.contentType ?? t("unknownType"),
            size(attachment.sizeBytes) ?? t("unknownSize"),
          ].join(" · ");
          return (
            <li
              key={attachment.id}
              className="flex items-center gap-3 rounded-xl border bg-card p-2.5 transition-colors duration-(--motion-fast) hover:bg-muted/50"
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                <FileText className="size-5" aria-hidden="true" />
              </span>
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium" title={attachment.filename}>
                  {attachment.filename}
                </span>
                <span className="truncate text-xs text-muted-foreground">{details}</span>
                <span
                  className={cn(
                    "flex items-center gap-1 text-xs",
                    state === "clean" && "text-success",
                    (state === "waiting" || state === "unscanned") && "text-muted-foreground",
                    (state === "blocked" || state === "failed" || state === "risky") && "text-destructive",
                  )}
                >
                  {state === "clean" ? (
                    <ShieldCheck className="size-3.5" aria-hidden="true" />
                  ) : state === "unscanned" ? (
                    <ShieldQuestion className="size-3.5" aria-hidden="true" />
                  ) : state === "risky" ? (
                    <TriangleAlert className="size-3.5" aria-hidden="true" />
                  ) : state === "waiting" ? (
                    <Clock className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ShieldAlert className="size-3.5" aria-hidden="true" />
                  )}
                  {t(`state.${state}`)}
                </span>
              </div>
              {attachment.downloadable && (attachment.riskReasons?.length ?? 0) > 0 ? (
                // A risky file asks first; the server refuses it otherwise.
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("download", { name: attachment.filename })}
                  onClick={() => setConfirming(attachment)}
                >
                  <Download />
                </Button>
              ) : attachment.downloadable ? (
                <Button variant="ghost" size="icon" asChild>
                  <a
                    href={downloadHref(attachment, false)}
                    aria-label={t("download", { name: attachment.filename })}
                    rel="noreferrer"
                  >
                    <Download />
                  </a>
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirm.title")}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-2">
                <p>{t("confirm.body", { name: confirming?.filename ?? "" })}</p>
                <ul className="list-disc ps-5 text-start">
                  {risks.map((risk) => (
                    <li key={risk}>{t(`risk.${risk}`)}</li>
                  ))}
                </ul>
                <p>{t("confirm.advice")}</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("confirm.cancel")}</AlertDialogCancel>
            {confirming && (
              <AlertDialogAction asChild variant="destructive">
                <a href={downloadHref(confirming, true)} rel="noreferrer" onClick={() => setConfirming(null)}>
                  {t("confirm.accept")}
                </a>
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function attachmentState(
  attachment: AttachmentInfo,
): "clean" | "unscanned" | "risky" | "waiting" | "blocked" | "failed" {
  if (attachment.downloadable && (attachment.riskReasons?.length ?? 0) > 0) return "risky";
  if (attachment.downloadable) return attachment.scanStatus === "UNSCANNED" ? "unscanned" : "clean";
  if (attachment.scanStatus === "INFECTED") return "blocked";
  if (attachment.scanStatus === "ERROR") return "failed";
  return "waiting";
}
