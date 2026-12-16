"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { MoreHorizontal } from "lucide-react";
import { toast } from "sonner";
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
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ConfirmPermanentDialog } from "@/components/mail/confirm-dialog";
import { useMailDates } from "@/components/mail/mail-format";
import { adminApi, AdminApiError, type DnsToken } from "@/components/admin/admin-api";
import { domainErrorKey } from "@/components/admin/domain-errors";
import { KeyHint } from "@/components/admin/key-hint";

/** The Cloudflare tokens saved for changing DNS: rename, replace or remove. Nothing without any. */
export function DnsTokensSection() {
  const t = useTranslations("admin.providers.dnsTokens");
  const tProviders = useTranslations("admin.providers");
  const tErrors = useTranslations("admin.domains.errors");
  const { fullTime } = useMailDates();
  const [tokens, setTokens] = useState<DnsToken[]>([]);
  const [editing, setEditing] = useState<{ token: DnsToken; change: "name" | "token" } | null>(null);
  const [removing, setRemoving] = useState<DnsToken | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    adminApi
      .dnsTokens()
      .then((body) => setTokens(Array.isArray(body.data) ? body.data : []))
      .catch(() => {});
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function act(work: () => Promise<unknown>, success: string) {
    setBusy(true);
    try {
      await work();
      toast.success(success);
      load();
      return true;
    } catch (error) {
      toast.error(
        tErrors(domainErrorKey(error instanceof AdminApiError ? { code: error.code, status: error.status } : {})),
      );
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (tokens.length === 0) return null;
  return (
    <section aria-labelledby="dns-tokens" className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <h2 id="dns-tokens" className="text-base font-semibold">
          {t("title")}
        </h2>
        <p className="text-sm text-muted-foreground">{t("description")}</p>
      </div>
      <ul aria-label={t("listLabel")} className="flex flex-col divide-y rounded-2xl border bg-card">
        {tokens.map((token) => (
          <li key={token.id} className="flex items-center gap-3 px-5 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-2 font-medium">
                <span className="truncate">{token.name}</span> <KeyHint hint={token.keyHint} />
              </span>
              <span className="text-sm text-muted-foreground">{t("saved", { time: fullTime(token.checkedAt) })}</span>
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label={tProviders("actionsFor", { name: token.name })}>
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setEditing({ token, change: "name" })}>{t("rename")}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setEditing({ token, change: "token" })}>{t("replace")}</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" disabled={busy} onSelect={() => setRemoving(token)}>
                  {t("remove")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </li>
        ))}
      </ul>
      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="sm:max-w-sm">
          {editing ? (
            <EditForm
              key={`${editing.token.id}-${editing.change}`}
              token={editing.token}
              change={editing.change}
              busy={busy}
              onClose={() => setEditing(null)}
              onSave={async (value) => {
                const { token, change } = editing;
                const done = await act(
                  () => adminApi.updateDnsToken(token.id, change === "name" ? { name: value } : { token: value }),
                  t(change === "name" ? "renamed" : "replaced"),
                );
                if (done) setEditing(null);
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      <ConfirmPermanentDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={t("removeTitle", { name: removing?.name ?? "" })}
        description={t("removeBody")}
        confirmLabel={t("remove")}
        onConfirm={() => {
          const token = removing;
          setRemoving(null);
          if (token) void act(() => adminApi.removeDnsToken(token.id), t("removed", { name: token.name }));
        }}
      />
    </section>
  );
}

function EditForm({
  token,
  change,
  busy,
  onClose,
  onSave,
}: {
  token: DnsToken;
  change: "name" | "token";
  busy: boolean;
  onClose: () => void;
  onSave: (value: string) => Promise<void>;
}) {
  const t = useTranslations("admin.providers.dnsTokens");
  const tProviders = useTranslations("admin.providers");
  const naming = change === "name";
  const [value, setValue] = useState(naming ? token.name : "");
  const ready = value.trim().length >= (naming ? 1 : 8);
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) void onSave(value.trim());
      }}
    >
      <DialogHeader>
        <DialogTitle>{naming ? t("renameTitle") : t("replaceTitle", { name: token.name })}</DialogTitle>
        {naming ? null : <DialogDescription>{t("replaceBody")}</DialogDescription>}
      </DialogHeader>
      <div className="grid gap-2">
        <Label htmlFor="dns-token-value">{naming ? tProviders("connectionName") : t("token")}</Label>
        <Input
          id="dns-token-value"
          type={naming ? "text" : "password"}
          value={value}
          maxLength={naming ? 80 : 512}
          autoComplete="off"
          onChange={(event) => setValue(event.target.value)}
          required
        />
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {tProviders("cancel")}
        </Button>
        <Button type="submit" disabled={busy || !ready}>
          {naming ? tProviders("save") : t("check")}
        </Button>
      </DialogFooter>
    </form>
  );
}
