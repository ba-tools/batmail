"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { CheckCircle2, CloudOff, LockKeyhole, RefreshCw, Send } from "lucide-react";
import { BrandMark } from "@/components/brand/logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  getOfflineAccounts,
  listOfflineMessages,
  saveOfflineDraft,
  type OfflineAccount,
} from "@/lib/offline-vault";
import { mailboxDisplayName } from "@/modules/mailbox/domain/mailbox-address";
import { isSafeNextPath } from "@/platform/session/domain/next-path";

type OfflineMessage = {
  id: string;
  fromAddress: string;
  subject: string | null;
  textBody: string | null;
  createdAt: string;
};

function recipientList(value: string) {
  return value
    .split(/[,;\s]+/)
    .map((address) => address.trim())
    .filter(Boolean)
    .map((address) => ({ type: "TO" as const, address }));
}

/** How often the offline screen asks whether Batmail answers again. */
const RECHECK_MS = 5000;

/**
 * Whether Batmail answers again. Only a good answer counts: a proxy in front
 * can answer for it while the app itself is still down. Checked on a timer,
 * when the browser says it is online, and when the screen is shown again.
 */
function useBatmailReachable() {
  const [reachable, setReachable] = useState(false);
  useEffect(() => {
    // Only when the connection dropped on a page; opened on purpose, the
    // screen stays.
    if (!returnPath()) return;
    let stopped = false;
    async function check() {
      // The browser is sure when it says offline (only "online" can be wrong).
      if (stopped || document.visibilityState === "hidden" || !navigator.onLine) return;
      try {
        const response = await fetch("/manifest.webmanifest", { cache: "no-store", credentials: "omit" });
        if (!stopped && response.ok) setReachable(true);
      } catch {
        // Still offline.
      }
    }
    void check();
    const timer = window.setInterval(() => void check(), RECHECK_MS);
    const onChange = () => void check();
    window.addEventListener("online", onChange);
    document.addEventListener("visibilitychange", onChange);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener("online", onChange);
      document.removeEventListener("visibilitychange", onChange);
    };
  }, []);
  return reachable;
}

/**
 * The offline screen: drafts written here are encrypted on the
 * device and sync, without duplicates, once the app is back online. The
 * installable app adds its offline mail to it.
 */
export function OfflineComposer() {
  const t = useTranslations("offline");
  const [accounts, setAccounts] = useState<OfflineAccount[]>([]);
  const [accountId, setAccountId] = useState("");
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [text, setText] = useState("");
  const [saved, setSaved] = useState<"draft" | "queued" | null>(null);
  const [saving, setSaving] = useState(false);
  const [kept, setKept] = useState<OfflineMessage[]>([]);
  const [reading, setReading] = useState<OfflineMessage | null>(null);
  const reachable = useBatmailReachable();
  // Nothing half-written: go straight back to where the connection dropped.
  const untouched = !to && !subject && !text && !reading;

  useEffect(() => {
    if (!reachable || !untouched) return;
    window.location.replace(returnPath() ?? "/");
  }, [reachable, untouched]);

  useEffect(() => {
    void getOfflineAccounts().then((stored) => {
      setAccounts(stored);
      setAccountId(stored[0]?.id ?? "");
    });
    // Only on devices that opted in to offline mail.
    void listOfflineMessages<OfflineMessage>()
      .then((messages) =>
        setKept([...messages].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50)),
      )
      .catch(() => setKept([]));
  }, []);

  async function store(sendRequested: boolean) {
    if (!accountId || recipientList(to).length === 0 || !text.trim()) return;
    setSaving(true);
    try {
      await saveOfflineDraft({
        accountId,
        subject,
        text,
        recipients: recipientList(to),
        sendRequested,
      });
      setSaved(sendRequested ? "queued" : "draft");
      setTo("");
      setSubject("");
      setText("");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="mx-auto grid min-h-dvh w-full animate-area-in max-w-5xl gap-8 px-4 py-10 md:grid-cols-[1fr_1.2fr] md:items-start md:py-16">
      <section aria-labelledby="offline-title" className="flex flex-col gap-4">
        <BrandMark className="size-11" />
        {reachable ? (
          <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl bg-brand-soft p-3.5 text-sm text-brand-soft-foreground">
            <span className="flex-1">{t("backOnline")}</span>
            <Button size="sm" onClick={() => window.location.replace(returnPath() ?? "/")}>
              <RefreshCw />
              {t("openBatmail")}
            </Button>
          </div>
        ) : (
          <p className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <CloudOff className="size-4" aria-hidden="true" />
            {t("eyebrow")}
          </p>
        )}
        <h1 id="offline-title" className="text-display font-semibold">
          {t("title")}
        </h1>
        <p className="text-muted-foreground">{t("body")}</p>
        <p className="flex items-start gap-2 rounded-xl bg-muted p-3.5 text-sm">
          <LockKeyhole className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          {t("privacy")}
        </p>
        {kept.length > 0 && (
          <section aria-labelledby="offline-kept" className="flex flex-col gap-2">
            <h2 id="offline-kept" className="text-base font-semibold">
              {t("keptTitle")}
            </h2>
            {reading ? (
              <article className="flex flex-col gap-2 rounded-2xl border bg-card p-4">
                <Button variant="ghost" size="sm" className="self-start" onClick={() => setReading(null)}>
                  {t("backToKept")}
                </Button>
                <h3 className="font-semibold break-words">{reading.subject?.trim() || t("noSubject")}</h3>
                <p className="text-sm text-muted-foreground">{mailboxDisplayName(reading.fromAddress)}</p>
                {/* Plain text only here: no frame or remote content offline. */}
                <pre className="font-sans text-sm break-words whitespace-pre-wrap">
                  {reading.textBody ?? t("noText")}
                </pre>
              </article>
            ) : (
              <ul className="flex flex-col divide-y overflow-hidden rounded-2xl border bg-card">
                {kept.map((message) => (
                  <li key={message.id}>
                    <button
                      type="button"
                      onClick={() => setReading(message)}
                      className="flex w-full flex-col gap-0.5 px-4 py-2.5 text-start transition-colors duration-(--motion-fast) hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      <span className="truncate text-sm font-medium">{mailboxDisplayName(message.fromAddress)}</span>
                      <span className="truncate text-sm text-muted-foreground">
                        {message.subject?.trim() || t("noSubject")}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </section>

      <section aria-label={t("formLabel")} className="rounded-3xl bg-card p-5 shadow-floating ring-1 ring-foreground/6 sm:p-7">
        {saved ? (
          <div className="flex flex-col items-start gap-3" role="status">
            <CheckCircle2 className="size-6 text-success" aria-hidden="true" />
            <h2 className="text-lg font-semibold">
              {saved === "queued" ? t("queuedTitle") : t("savedTitle")}
            </h2>
            <p className="text-sm text-muted-foreground">{t("savedBody")}</p>
            <Button variant="outline" onClick={() => setSaved(null)}>
              {t("another")}
            </Button>
          </div>
        ) : accounts.length === 0 ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t("noAddresses")}
          </p>
        ) : (
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void store(false);
            }}
          >
            <h2 className="text-lg font-semibold">{t("newMessage")}</h2>
            <div className="grid gap-1.5">
              <Label id="offline-from">{t("from")}</Label>
              <Select value={accountId} onValueChange={setAccountId}>
                <SelectTrigger aria-labelledby="offline-from">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {accounts.map((account) => (
                    <SelectItem key={account.id} value={account.id}>
                      {account.displayName
                        ? `${account.displayName} <${account.emailAddress}>`
                        : account.emailAddress}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="offline-to">{t("to")}</Label>
              <Input
                id="offline-to"
                value={to}
                onChange={(event) => setTo(event.target.value)}
                placeholder={t("toHint")}
                autoComplete="email"
                required
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="offline-subject">{t("subject")}</Label>
              <Input
                id="offline-subject"
                value={subject}
                onChange={(event) => setSubject(event.target.value)}
                maxLength={998}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="offline-body">{t("message")}</Label>
              <Textarea
                id="offline-body"
                value={text}
                onChange={(event) => setText(event.target.value)}
                className="min-h-48"
                required
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="outline" disabled={saving}>
                {t("save")}
              </Button>
              <Button type="button" disabled={saving} onClick={() => void store(true)}>
                <Send className="rtl:-scale-x-100" />
                {t("queue")}
              </Button>
            </div>
          </form>
        )}
      </section>
    </main>
  );
}

/** The page the connection dropped on, when it is one of this site's. */
function returnPath(): string | null {
  const next = new URLSearchParams(window.location.search).get("next");
  return isSafeNextPath(next) ? next : null;
}
