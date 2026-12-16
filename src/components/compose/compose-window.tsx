"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  CircleAlert,
  Clock,
  FileText,
  Maximize2,
  Minimize2,
  Minus,
  Paperclip,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { RichTextEditor, RichTextView } from "@/components/compose/rich-text-editor";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { MailApiError } from "@/components/mail/mail-api";
import { useByteSize } from "@/components/mail/mail-format";
import { useMailboxData } from "@/components/mail/mailbox-data";
import {
  useCompose,
  type ComposeWindowState,
} from "@/components/compose/compose-context";
import { RecipientField } from "@/components/compose/recipient-field";
import { useComposer } from "@/components/compose/use-composer";

/** All open composers: stacked at the bottom on desktop, full screen on a phone. */
export function ComposeDock() {
  const { windows } = useCompose();
  const isMobile = useIsMobile();
  if (windows.length === 0) return null;
  const front = windows.at(-1)!;
  return (
    <div
      className={cn(
        "pointer-events-none fixed z-40",
        isMobile ? "inset-0" : "end-4 bottom-0 flex flex-row-reverse items-end gap-3",
      )}
    >
      {[...windows].reverse().map((window) => (
        <ComposeWindow
          key={window.key}
          window={window}
          hidden={isMobile && window.key !== front.key}
          fullScreen={isMobile}
        />
      ))}
    </div>
  );
}

function ComposeWindow({
  window: state,
  hidden,
  fullScreen,
}: {
  window: ComposeWindowState;
  hidden: boolean;
  fullScreen: boolean;
}) {
  const t = useTranslations("compose");
  const { closeWindow, setMinimized, setExpanded, setDraftId } = useCompose();
  const { addresses, refreshSummary, bumpRevision } = useMailboxData();
  const active = addresses.filter((address) => address.isActive);
  const composer = useComposer(state.init, state.init.accountId ?? null);
  const size = useByteSize();
  const titleId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [showCopies, setShowCopies] = useState(false);
  const [sending, setSending] = useState(false);
  const [dragging, setDragging] = useState(false);
  const minimized = state.minimized && !fullScreen;
  const expanded = state.expanded && !fullScreen;
  const { fields, phase } = composer;
  const from = active.find((address) => address.id === fields.accountId) ??
    addresses.find((address) => address.id === fields.accountId);

  // Remember which draft this window holds, so reopening it brings it forward.
  useEffect(() => {
    if (composer.draftId && composer.draftId !== state.draftId) {
      setDraftId(state.key, composer.draftId);
    }
  }, [composer.draftId, setDraftId, state.draftId, state.key]);

  // With exactly one address there is nothing to choose.
  const { chooseFrom } = composer;
  useEffect(() => {
    if (phase === "chooseFrom" && active.length === 1) chooseFrom(active[0].id);
  }, [active, chooseFrom, phase]);

  useEffect(() => {
    if (fields.cc.length > 0 || fields.bcc.length > 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setShowCopies(true);
    }
  }, [fields.bcc.length, fields.cc.length]);

  async function close() {
    if (composer.draftId && !(await composer.flush())) {
      toast.error(t("closeUnsaved"));
      return;
    }
    closeWindow(state.key);
    bumpRevision();
  }

  async function discard() {
    try {
      await composer.discard();
      toast.success(t("discarded"));
      closeWindow(state.key);
      bumpRevision();
    } catch {
      toast.error(t("discardFailed"));
    }
  }

  async function send() {
    if (!composer.canSend || sending) return;
    setSending(true);
    try {
      await composer.send();
      // Never "sent" until the provider accepts it.
      toast.success(t("queued"));
      closeWindow(state.key);
      refreshSummary();
      bumpRevision();
    } catch (error) {
      const code = error instanceof MailApiError ? error.code : null;
      if (code === "RECIPIENT_SUPPRESSED" && error instanceof MailApiError) {
        // Names the addresses: the writer typed them.
        toast.error(
          t("suppressed", { count: error.suppressed.length, addresses: error.suppressed.join(", ") }),
          { duration: 12_000 },
        );
        return;
      }
      toast.error(
        code === "ATTACHMENTS_NOT_READY"
          ? t("filesNotReady")
          : code === "NOT_SAVED" || code === "DRAFT_REVISION_CONFLICT"
            ? t("notSaved")
            : code === "SENDING_ACCOUNT_NOT_FOUND"
              ? t("cantSendFrom")
              : t("sendFailed"),
      );
    } finally {
      setSending(false);
    }
  }

  const title = fields.subject.trim() || t("newMessage");

  return (
    <section
      role="dialog"
      aria-labelledby={titleId}
      hidden={hidden}
      className={cn(
        "pointer-events-auto flex flex-col overflow-hidden bg-background shadow-floating ring-1 ring-foreground/8",
        // Opening rises from the bottom edge; minimising and restoring ease
        // the window's size rather than jumping.
        "animate-in fade-in-0 slide-in-from-bottom-4 duration-(--motion-slow) ease-(--ease-enter)",
        "[interpolate-size:allow-keywords] transition-[width,height,border-radius] duration-(--motion-slow) ease-(--ease-standard)",
        fullScreen
          ? "fixed inset-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] slide-in-from-bottom-8"
          : expanded
            ? "fixed inset-x-[max(2rem,calc(50vw-32rem))] inset-y-8 rounded-3xl zoom-in-[0.97]"
            : minimized
              ? "h-12 w-72 rounded-t-2xl"
              : "h-[min(38rem,calc(100dvh-5rem))] w-[min(34rem,calc(100vw-2rem))] rounded-t-2xl",
        dragging && "ring-2 ring-ring",
      )}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          void send();
        }
      }}
      onDragOver={(event) => {
        if (!composer.draftId) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void composer.addFiles([...event.dataTransfer.files]);
      }}
    >
      <header className="flex h-12 shrink-0 items-center gap-0.5 bg-muted ps-4 pe-1.5">
        <h2 id={titleId} className="min-w-0 flex-1 truncate text-sm font-semibold">
          {title}
        </h2>
        {!fullScreen && (
          <>
            <HeaderButton
              label={minimized ? t("restore") : t("minimize")}
              onClick={() => setMinimized(state.key, !minimized)}
            >
              <Minus />
            </HeaderButton>
            <HeaderButton
              label={expanded ? t("shrink") : t("expand")}
              onClick={() => setExpanded(state.key, !expanded)}
            >
              {expanded ? <Minimize2 /> : <Maximize2 />}
            </HeaderButton>
          </>
        )}
        <HeaderButton label={t("close")} onClick={() => void close()}>
          <X />
        </HeaderButton>
      </header>

      {!minimized && (
        <>
          {phase === "failed" ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <CircleAlert className="size-6 text-destructive" aria-hidden="true" />
              <p className="text-sm">
                {composer.problem === "missing" ? t("missing") : t("startFailed")}
              </p>
              <Button variant="outline" onClick={() => closeWindow(state.key)}>
                {t("close")}
              </Button>
            </div>
          ) : phase === "starting" ? (
            <div className="flex flex-col gap-3 p-4" role="status" aria-label={t("opening")}>
              <Skeleton className="h-8 w-2/3" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-40 w-full" />
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex min-h-11 items-center gap-2 border-b px-3">
                <span className="w-12 shrink-0 text-sm text-muted-foreground" id={`${titleId}-from`}>
                  {t("from")}
                </span>
                <Select value={fields.accountId ?? undefined} onValueChange={composer.chooseFrom}>
                  <SelectTrigger
                    aria-labelledby={`${titleId}-from`}
                    className="h-8 min-w-0 flex-1 border-0 px-1 shadow-none font-medium"
                  >
                    <SelectValue placeholder={t("chooseFrom")} />
                  </SelectTrigger>
                  <SelectContent>
                    {active.map((address) => (
                      <SelectItem key={address.id} value={address.id}>
                        {address.displayName
                          ? `${address.displayName} <${address.emailAddress}>`
                          : address.emailAddress}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {!showCopies && (
                  <Button variant="ghost" size="sm" onClick={() => setShowCopies(true)}>
                    {t("ccBcc")}
                  </Button>
                )}
              </div>
              {phase === "chooseFrom" ? (
                <p className="p-4 text-sm text-muted-foreground">{t("chooseFromFirst")}</p>
              ) : (
                <>
                  <RecipientField
                    label={t("to")}
                    values={fields.to}
                    onChange={(to) => composer.update({ to })}
                    autoFocus={fields.to.length === 0}
                  />
                  {showCopies && (
                    <>
                      <RecipientField
                        label={t("cc")}
                        values={fields.cc}
                        onChange={(cc) => composer.update({ cc })}
                      />
                      <RecipientField
                        label={t("bcc")}
                        values={fields.bcc}
                        onChange={(bcc) => composer.update({ bcc })}
                      />
                    </>
                  )}
                  <Input
                    value={fields.subject}
                    onChange={(event) => composer.update({ subject: event.target.value })}
                    placeholder={t("subject")}
                    aria-label={t("subject")}
                    maxLength={998}
                    className="h-11 rounded-none border-0 border-b px-3 shadow-none focus-visible:ring-0"
                  />
                  <RichTextEditor
                    value={fields.body}
                    onChange={(body) => composer.update({ body })}
                    label={t("body")}
                    placeholder={t("bodyPlaceholder")}
                    autoFocus={fields.to.length > 0}
                    className="min-h-40 flex-1"
                  />
                  <SignatureRow
                    address={from?.emailAddress ?? null}
                    signatureHtml={from?.signatureHtml ?? null}
                    included={fields.includeSignature}
                    onChange={(includeSignature) => composer.update({ includeSignature })}
                  />
                  {(composer.attachments.length > 0 ||
                    composer.uploads.length > 0 ||
                    composer.failedUploads.length > 0) && (
                    <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto border-t px-3 py-2" aria-label={t("files")}>
                      {composer.uploads.map((upload) => (
                        <li key={upload.key} className="flex flex-col gap-1 text-sm">
                          <span className="truncate">{t("uploading", { name: upload.filename })}</span>
                          <Progress value={Math.round(upload.fraction * 100)} aria-label={t("uploadProgress")} />
                        </li>
                      ))}
                      {composer.failedUploads.map((failed) => (
                        <li key={failed.key} className="flex items-center gap-2 rounded-lg bg-destructive/5 px-2.5 py-1.5 text-sm">
                          <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{t("uploadUnfinished", { name: failed.file.name })}</span>
                          <Button size="sm" variant="outline" onClick={() => composer.retryUpload(failed)}>
                            {t("retryUpload")}
                          </Button>
                        </li>
                      ))}
                      {composer.attachments.map((attachment) => (
                        <li key={attachment.id} className="flex items-center gap-2 rounded-lg bg-muted px-2.5 py-1.5 text-sm animate-swap-in">
                          <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate" title={attachment.filename}>
                            {attachment.filename}
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground">{size(attachment.sizeBytes)}</span>
                          <FileState state={attachment.state} reason={attachment.rejectReason} />
                          <HeaderButton
                            label={t("removeFile", { name: attachment.filename })}
                            onClick={() => void composer.removeFile(attachment.id)}
                          >
                            <X />
                          </HeaderButton>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
              {composer.problem && phase !== "chooseFrom" && (
                <p className="flex items-start gap-2 border-t bg-destructive/5 px-3 py-2 text-sm text-destructive" role="alert">
                  <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span className="flex-1">{t(`problem.${composer.problem}`)}</span>
                  <button type="button" className="underline underline-offset-2" onClick={composer.clearProblem}>
                    {t("dismiss")}
                  </button>
                </p>
              )}
              {composer.saveState === "conflict" && (
                <div className="flex flex-wrap items-center gap-2 border-t bg-warning/10 px-3 py-2 text-sm" role="alert">
                  <span className="min-w-[12rem] flex-1">{t("conflict")}</span>
                  <Button size="sm" variant="outline" onClick={() => void composer.loadTheirs()}>
                    {t("loadTheirs")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void composer.keepMine()}>
                    {t("keepMine")}
                  </Button>
                </div>
              )}
              <footer className="flex shrink-0 flex-col gap-1 border-t px-3 py-2.5">
                <div className="flex items-center gap-1">
                  <Button
                    className="me-1 rounded-full px-4"
                    onClick={() => void send()}
                    disabled={!composer.canSend || sending}
                    aria-describedby={`${titleId}-identity`}
                  >
                    <Send className="rtl:-scale-x-100" />
                    {sending ? t("sending") : t("send")}
                  </Button>
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    hidden
                    onChange={(event) => {
                      void composer.addFiles([...(event.target.files ?? [])]);
                      event.target.value = "";
                    }}
                  />
                  <HeaderButton
                    label={t("attach")}
                    disabled={!composer.draftId}
                    onClick={() => fileInput.current?.click()}
                  >
                    <Paperclip />
                  </HeaderButton>
                  <span className="ms-auto text-xs text-muted-foreground" role="status" aria-live="polite">
                    <SaveLabel state={composer.saveState} onRetry={composer.retrySave} />
                  </span>
                  <HeaderButton
                    label={t("discard")}
                    disabled={!composer.draftId}
                    onClick={() => void discard()}
                  >
                    <Trash2 />
                  </HeaderButton>
                </div>
                {/* The exact sending identity, every time, before Send. */}
                <p id={`${titleId}-identity`} className="truncate text-xs text-muted-foreground">
                  {from
                    ? t("sendingAs", {
                        identity: from.displayName
                          ? `${from.displayName} <${from.emailAddress}>`
                          : from.emailAddress,
                      })
                    : t("noIdentity")}
                  {composer.filesWaiting ? ` · ${t("waitingForFiles")}` : ""}
                </p>
              </footer>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * The sending address's signature, added under the message when it is sent.
 * It follows the From address and can be left out of this message.
 */
function SignatureRow({
  address,
  signatureHtml,
  included,
  onChange,
}: {
  address: string | null;
  signatureHtml: string | null;
  included: boolean;
  onChange: (included: boolean) => void;
}) {
  const t = useTranslations("compose");
  if (!address) return null;
  if (!signatureHtml) {
    return (
      <p className="flex shrink-0 items-center gap-2 border-t px-3 py-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">{t("noSignature", { address })}</span>
        <a href="/admin/addresses" className="shrink-0 underline underline-offset-2 hover:text-foreground">
          {t("setSignature")}
        </a>
      </p>
    );
  }
  return (
    <div className="flex max-h-28 shrink-0 items-start gap-2 overflow-y-auto border-t px-3 py-1.5 text-xs text-muted-foreground">
      <div className="min-w-0 flex-1">
        {included ? (
          <>
            <span aria-hidden="true">-- </span>
            <RichTextView html={signatureHtml} label={t("signatureFrom", { address })} className="text-xs" />
          </>
        ) : (
          <span>{t("signatureLeftOut")}</span>
        )}
      </div>
      <button
        type="button"
        onClick={() => onChange(!included)}
        className="shrink-0 rounded underline underline-offset-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {included ? t("removeSignature") : t("addSignature")}
      </button>
    </div>
  );
}

function SaveLabel({ state, onRetry }: { state: string; onRetry: () => void }) {
  const t = useTranslations("compose.save");
  if (state === "saving") return <>{t("saving")}</>;
  if (state === "saved") return <>{t("saved")}</>;
  if (state === "unsaved") return <>{t("unsaved")}</>;
  if (state === "conflict") return <>{t("conflict")}</>;
  if (state === "error") {
    return (
      <button type="button" className="text-destructive underline underline-offset-2" onClick={onRetry}>
        {t("error")}
      </button>
    );
  }
  return null;
}

function FileState({ state, reason }: { state: string; reason: string | null }) {
  const t = useTranslations("compose.file");
  if (state === "READY") {
    return (
      <span className="flex shrink-0 items-center gap-1 text-xs text-success">
        <ShieldCheck className="size-3.5" aria-hidden="true" />
        {t("ready")}
      </span>
    );
  }
  if (state === "REJECTED") {
    return (
      <span className="flex shrink-0 items-center gap-1 text-xs text-destructive">
        <ShieldAlert className="size-3.5" aria-hidden="true" />
        {reason === "MALWARE_DETECTED" ? t("infected") : t("rejected")}
      </span>
    );
  }
  return (
    <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
      <Clock className="size-3.5" aria-hidden="true" />
      {t("checking")}
    </span>
  );
}

function HeaderButton({
  label,
  children,
  ...props
}: React.ComponentProps<typeof Button> & { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={label} {...props}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
