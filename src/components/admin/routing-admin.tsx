"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { ArrowDown, ArrowUp, MoreHorizontal, Plus, Split, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { ConfirmPermanentDialog } from "@/components/mail/confirm-dialog";
import { AdminPage } from "@/components/admin/admin-page";
import {
  adminApi,
  AdminApiError,
  type RouteResult,
  type RoutingDomain,
  type RoutingRule,
  type RuleDraft,
} from "@/components/admin/admin-api";

const NONE = "none";
const SAME = "same";

/** Admin → Routing: aliases, the catch-all, rules, and a check. */
export function RoutingAdmin() {
  const t = useTranslations("admin.routing");
  const [domains, setDomains] = useState<RoutingDomain[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [domainId, setDomainId] = useState<string | null>(null);

  const load = useCallback(() => {
    adminApi
      .routing()
      .then((body) => {
        setDomains(body.data);
        setFailed(false);
        setDomainId((current) =>
          current && body.data.some((domain) => domain.id === current) ? current : (body.data[0]?.id ?? null),
        );
      })
      .catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const domain = domains?.find((entry) => entry.id === domainId) ?? null;

  return (
    <AdminPage
      title={t("title")}
      description={t("description")}
      actions={
        domains && domains.length > 1 ? (
          <Select value={domainId ?? undefined} onValueChange={setDomainId}>
            <SelectTrigger className="w-64 max-w-full" aria-label={t("domainLabel")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {domains.map((entry) => (
                <SelectItem key={entry.id} value={entry.id}>
                  {entry.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : undefined
      }
    >
      {domains === null && !failed ? (
        <div className="flex flex-col gap-2" role="status" aria-label={t("loading")}>
          <Skeleton className="h-24" />
          <Skeleton className="h-40" />
        </div>
      ) : failed ? (
        <div className="flex flex-col items-start gap-3 rounded-2xl border bg-card p-5">
          <p className="text-sm">{t("loadFailed")}</p>
          <Button variant="outline" onClick={load}>
            {t("retry")}
          </Button>
        </div>
      ) : !domain ? (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed bg-card/50 p-12 text-center">
          <Split className="size-6 text-muted-foreground" aria-hidden="true" />
          <p className="font-medium">{t("emptyTitle")}</p>
          <p className="text-sm text-muted-foreground">{t("emptyBody")}</p>
        </div>
      ) : (
        <DomainRouting key={domain.id} domain={domain} onChanged={load} />
      )}
    </AdminPage>
  );
}

function errorMessage(t: ReturnType<typeof useTranslations>, error: unknown) {
  const code = error instanceof AdminApiError ? error.code : null;
  switch (code) {
    case "NAME_TAKEN":
    case "FORWARD_TO_OWN_DOMAIN":
    case "REJECT_NEEDS_CONDITION":
    case "RULES_CHANGED":
    case "VALIDATION_ERROR":
      return t(`error.${code}`);
    default:
      return t("error.generic");
  }
}

function DomainRouting({ domain, onChanged }: { domain: RoutingDomain; onChanged: () => void }) {
  const t = useTranslations("admin.routing");
  const [addingAlias, setAddingAlias] = useState(false);
  const [editing, setEditing] = useState<RoutingRule | "new" | null>(null);
  const [deleting, setDeleting] = useState<RoutingRule | null>(null);
  const [rules, setRules] = useState(domain.rules);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRules(domain.rules);
  }, [domain.rules]);
  const addressOf = useCallback(
    (id: string | null) => domain.addresses.find((address) => address.id === id)?.emailAddress ?? null,
    [domain.addresses],
  );

  async function run(action: () => Promise<unknown>, done: string) {
    try {
      await action();
      toast.success(done);
    } catch (error) {
      toast.error(errorMessage(t, error));
    } finally {
      onChanged();
    }
  }

  async function move(index: number, by: -1 | 1) {
    const next = [...rules];
    const [rule] = next.splice(index, 1);
    next.splice(index + by, 0, rule);
    setRules(next);
    await run(
      () => adminApi.orderRules(domain.id, next.map((entry) => entry.id)),
      t("rules.moved", { number: index + by + 1 }),
    );
  }

  return (
    <div className="flex flex-col gap-8">
      {!domain.receivingEnabled && (
        <p className="rounded-xl bg-muted p-3.5 text-sm" role="note">
          {t("notReceiving", { domain: domain.name })}
        </p>
      )}

      <section aria-labelledby="routing-catch-all" className="flex flex-col gap-3">
        <div>
          <h2 id="routing-catch-all" className="text-lg font-semibold">
            {t("catchAll.title")}
          </h2>
          <p className="text-sm text-muted-foreground">{t("catchAll.description", { domain: domain.name })}</p>
        </div>
        <Select
          value={domain.catchAllAccountId ?? NONE}
          onValueChange={(value) =>
            void run(
              () => adminApi.setCatchAll(domain.id, value === NONE ? null : value),
              value === NONE ? t("catchAll.cleared") : t("catchAll.set", { address: addressOf(value) ?? "" }),
            )
          }
        >
          <SelectTrigger className="w-full sm:w-96" aria-label={t("catchAll.label")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>{t("catchAll.none")}</SelectItem>
            {domain.addresses.map((address) => (
              <SelectItem key={address.id} value={address.id}>
                {t("catchAll.deliverTo", { address: address.emailAddress })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </section>

      <section aria-labelledby="routing-aliases" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="routing-aliases" className="text-lg font-semibold">
              {t("aliases.title")}
            </h2>
            <p className="text-sm text-muted-foreground">{t("aliases.description")}</p>
          </div>
          <Button variant="outline" onClick={() => setAddingAlias(true)} disabled={domain.addresses.length === 0}>
            <Plus />
            {t("aliases.add")}
          </Button>
        </div>
        {domain.aliases.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("aliases.empty")}</p>
        ) : (
          <ul className="divide-y overflow-hidden rounded-2xl border bg-card" aria-label={t("aliases.listLabel")}>
            {domain.aliases.map((alias) => (
              <li key={alias.id} className="flex items-center gap-3 px-4 py-2">
                <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                  <span className="truncate font-medium">{alias.emailAddress}</span>
                  <span className="truncate text-sm text-muted-foreground">
                    {t("aliases.goesTo", { address: addressOf(alias.accountId) ?? "" })}
                  </span>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("aliases.remove", { alias: alias.emailAddress })}
                  onClick={() =>
                    void run(() => adminApi.removeAlias(alias.id), t("aliases.removed", { alias: alias.emailAddress }))
                  }
                >
                  <X />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="routing-rules" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="routing-rules" className="text-lg font-semibold">
              {t("rules.title")}
            </h2>
            <p className="text-sm text-muted-foreground">{t("rules.description")}</p>
          </div>
          <Button variant="outline" onClick={() => setEditing("new")}>
            <Plus />
            {t("rules.add")}
          </Button>
        </div>
        {rules.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("rules.empty")}</p>
        ) : (
          <ol className="divide-y overflow-hidden rounded-2xl border bg-card" aria-label={t("rules.listLabel")}>
            {rules.map((rule, index) => (
              <li key={rule.id} className="flex items-center gap-3 px-4 py-3">
                <span className="w-6 shrink-0 text-sm tabular-nums text-muted-foreground" aria-hidden="true">
                  {index + 1}
                </span>
                <div className={`flex min-w-0 flex-1 flex-col gap-0.5 ${rule.enabled ? "" : "opacity-60"}`}>
                  <span className="text-sm">
                    <RuleSummary rule={rule} domainName={domain.name} addressOf={addressOf} />
                  </span>
                  {!rule.enabled && <span className="text-xs text-muted-foreground">{t("rules.off")}</span>}
                </div>
                <Switch
                  checked={rule.enabled}
                  aria-label={t("rules.enabledLabel", { number: index + 1 })}
                  onCheckedChange={(enabled) =>
                    void run(
                      () => adminApi.updateRule(rule.id, { ...draftOf(rule), enabled }),
                      enabled ? t("rules.turnedOn") : t("rules.turnedOff"),
                    )
                  }
                />
                <div className="flex">
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t("rules.moveUp", { number: index + 1 })}
                    disabled={index === 0}
                    onClick={() => void move(index, -1)}
                  >
                    <ArrowUp />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t("rules.moveDown", { number: index + 1 })}
                    disabled={index === rules.length - 1}
                    onClick={() => void move(index, 1)}
                  >
                    <ArrowDown />
                  </Button>
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" aria-label={t("rules.actionsFor", { number: index + 1 })}>
                      <MoreHorizontal />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => setEditing(rule)}>{t("rules.edit")}</DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(rule)}>
                      {t("rules.delete")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            ))}
          </ol>
        )}
      </section>

      <TryAddress domain={domain} addressOf={addressOf} />

      <AliasDialog
        open={addingAlias}
        domain={domain}
        onClose={() => setAddingAlias(false)}
        onSaved={() => {
          setAddingAlias(false);
          onChanged();
        }}
      />
      <RuleDialog
        rule={editing}
        domain={domain}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          onChanged();
        }}
      />
      <ConfirmPermanentDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={t("rules.deleteTitle")}
        description={t("rules.deleteBody")}
        confirmLabel={t("rules.delete")}
        onConfirm={() => {
          const rule = deleting;
          setDeleting(null);
          if (rule) void run(() => adminApi.deleteRule(rule.id), t("rules.deleted"));
        }}
      />
    </div>
  );
}

function draftOf(rule: RoutingRule): RuleDraft {
  return {
    enabled: rule.enabled,
    matchRecipient: rule.matchRecipient,
    matchFrom: rule.matchFrom,
    matchSubject: rule.matchSubject,
    action: rule.action,
    accountId: rule.accountId,
    forwardTo: rule.forwardTo,
    label: rule.label,
    skipInbox: rule.skipInbox,
  };
}

/** "Mail to news-*@domain from “newsletter”: deliver to hello@…, label News, skip the Inbox." */
function RuleSummary({
  rule,
  domainName,
  addressOf,
}: {
  rule: RoutingRule;
  domainName: string;
  addressOf: (id: string | null) => string | null;
}) {
  const t = useTranslations("admin.routing.summary");
  const conditions = [
    rule.matchRecipient ? t("to", { pattern: `${rule.matchRecipient}@${domainName}` }) : null,
    rule.matchFrom ? t("from", { words: rule.matchFrom }) : null,
    rule.matchSubject ? t("subject", { words: rule.matchSubject }) : null,
  ].filter(Boolean);
  const when = conditions.length ? conditions.join(t("and")) : t("any");
  let then: string;
  if (rule.action === "REJECT") then = t("reject");
  else if (rule.action === "FORWARD")
    then = t("forward", { to: rule.forwardTo ?? "", from: addressOf(rule.accountId) ?? "" });
  else {
    const parts = [
      rule.accountId ? t("deliverTo", { address: addressOf(rule.accountId) ?? "" }) : t("deliver"),
      rule.label ? t("label", { label: rule.label }) : null,
      rule.skipInbox ? t("skipInbox") : null,
    ].filter(Boolean);
    then = parts.join(t("listJoin"));
  }
  return (
    <>
      <span className="text-muted-foreground">{when}</span>
      <span aria-hidden="true"> → </span>
      <span className="sr-only">{`${t("then")} `}</span>
      <span className="font-medium">{then}</span>
    </>
  );
}

function AliasDialog({
  open,
  domain,
  onClose,
  onSaved,
}: {
  open: boolean;
  domain: RoutingDomain;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations("admin.routing");
  const [name, setName] = useState("");
  const [accountId, setAccountId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setName("");
    setAccountId(domain.addresses[0]?.id ?? "");
    setError(null);
  }, [open, domain.addresses]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await adminApi.addAlias(accountId, name.trim());
      toast.success(t("aliases.added", { alias: `${name.trim().toLowerCase()}@${domain.name}` }));
      onSaved();
    } catch (failure) {
      setError(errorMessage(t, failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t("aliases.add")}</DialogTitle>
            <DialogDescription>{t("aliases.dialogDescription")}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="alias-name">{t("aliases.nameLabel")}</Label>
            <div className="flex items-center gap-2">
              <Input
                id="alias-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                autoComplete="off"
                required
                maxLength={64}
                autoFocus
                className="flex-1"
              />
              <span className="text-sm text-muted-foreground">@{domain.name}</span>
            </div>
          </div>
          <div className="grid gap-2">
            <Label id="alias-account-label">{t("aliases.accountLabel")}</Label>
            <Select value={accountId} onValueChange={setAccountId}>
              <SelectTrigger aria-labelledby="alias-account-label">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {domain.addresses.map((address) => (
                  <SelectItem key={address.id} value={address.id}>
                    {address.emailAddress}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={saving || !name.trim() || !accountId}>
              {t("aliases.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const EMPTY_RULE: RuleDraft = {
  enabled: true,
  matchRecipient: null,
  matchFrom: null,
  matchSubject: null,
  action: "DELIVER",
  accountId: null,
  forwardTo: null,
  label: null,
  skipInbox: false,
};

function RuleDialog({
  rule,
  domain,
  onClose,
  onSaved,
}: {
  rule: RoutingRule | "new" | null;
  domain: RoutingDomain;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations("admin.routing");
  const id = useId();
  const [draft, setDraft] = useState<RuleDraft>(EMPTY_RULE);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (rule === null) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDraft(rule === "new" ? EMPTY_RULE : draftOf(rule));
    setError(null);
  }, [rule]);
  const set = (change: Partial<RuleDraft>) => setDraft((current) => ({ ...current, ...change }));
  const noCondition = !draft.matchRecipient?.trim() && !draft.matchFrom?.trim() && !draft.matchSubject?.trim();

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (draft.action === "REJECT" && noCondition) {
      setError(t("error.REJECT_NEEDS_CONDITION"));
      return;
    }
    setSaving(true);
    setError(null);
    const body: RuleDraft = {
      ...draft,
      matchRecipient: draft.matchRecipient?.trim() || null,
      matchFrom: draft.matchFrom?.trim() || null,
      matchSubject: draft.matchSubject?.trim() || null,
      accountId: draft.action === "REJECT" ? null : draft.accountId,
      forwardTo: draft.action === "FORWARD" ? draft.forwardTo?.trim() || null : null,
      label: draft.action === "DELIVER" ? draft.label?.trim() || null : null,
      skipInbox: draft.action === "DELIVER" && draft.skipInbox,
    };
    try {
      if (rule === "new") await adminApi.createRule(domain.id, body);
      else if (rule) await adminApi.updateRule(rule.id, body);
      toast.success(t("rules.saved"));
      onSaved();
    } catch (failure) {
      setError(errorMessage(t, failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={rule !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{rule === "new" ? t("rules.addTitle") : t("rules.editTitle")}</DialogTitle>
            <DialogDescription>{t("rules.dialogDescription")}</DialogDescription>
          </DialogHeader>
          <fieldset className="grid gap-3">
            <legend className="mb-1 text-sm font-medium">{t("rules.whenLegend")}</legend>
            <div className="grid gap-2">
              <Label htmlFor={`${id}-to`}>{t("rules.toLabel")}</Label>
              <div className="flex items-center gap-2">
                <Input
                  id={`${id}-to`}
                  value={draft.matchRecipient ?? ""}
                  onChange={(event) => set({ matchRecipient: event.target.value })}
                  placeholder={t("rules.anyName")}
                  aria-describedby={`${id}-to-hint`}
                  maxLength={130}
                  autoComplete="off"
                  className="flex-1"
                />
                <span className="text-sm text-muted-foreground">@{domain.name}</span>
              </div>
              <p id={`${id}-to-hint`} className="text-xs text-muted-foreground">
                {t("rules.toHint")}
              </p>
            </div>
            <div className="grid gap-2">
              <Label htmlFor={`${id}-from`}>{t("rules.fromLabel")}</Label>
              <Input
                id={`${id}-from`}
                value={draft.matchFrom ?? ""}
                onChange={(event) => set({ matchFrom: event.target.value })}
                placeholder={t("rules.anyone")}
                maxLength={320}
                autoComplete="off"
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor={`${id}-subject`}>{t("rules.subjectLabel")}</Label>
              <Input
                id={`${id}-subject`}
                value={draft.matchSubject ?? ""}
                onChange={(event) => set({ matchSubject: event.target.value })}
                placeholder={t("rules.anySubject")}
                maxLength={200}
                autoComplete="off"
              />
            </div>
          </fieldset>
          <fieldset className="grid gap-3">
            <legend className="mb-1 text-sm font-medium">{t("rules.thenLegend")}</legend>
            <Select value={draft.action} onValueChange={(value) => set({ action: value as RuleDraft["action"] })}>
              <SelectTrigger aria-label={t("rules.actionLabel")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="DELIVER">{t("rules.action.DELIVER")}</SelectItem>
                <SelectItem value="FORWARD">{t("rules.action.FORWARD")}</SelectItem>
                <SelectItem value="REJECT">{t("rules.action.REJECT")}</SelectItem>
              </SelectContent>
            </Select>
            {draft.action === "DELIVER" && (
              <>
                <div className="grid gap-2">
                  <Label id={`${id}-deliver-label`}>{t("rules.deliverToLabel")}</Label>
                  <Select
                    value={draft.accountId ?? SAME}
                    onValueChange={(value) => set({ accountId: value === SAME ? null : value })}
                  >
                    <SelectTrigger aria-labelledby={`${id}-deliver-label`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SAME}>{t("rules.sameAddress")}</SelectItem>
                      {domain.addresses.map((address) => (
                        <SelectItem key={address.id} value={address.id}>
                          {address.emailAddress}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-2">
                  <Label htmlFor={`${id}-label`}>{t("rules.labelLabel")}</Label>
                  <Input
                    id={`${id}-label`}
                    value={draft.label ?? ""}
                    onChange={(event) => set({ label: event.target.value })}
                    placeholder={t("rules.noLabel")}
                    maxLength={64}
                    autoComplete="off"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={`${id}-skip`}
                    checked={draft.skipInbox}
                    onCheckedChange={(checked) => set({ skipInbox: checked === true })}
                  />
                  <Label htmlFor={`${id}-skip`} className="font-normal">
                    {t("rules.skipInbox")}
                  </Label>
                </div>
              </>
            )}
            {draft.action === "FORWARD" && (
              <>
                <div className="grid gap-2">
                  <Label htmlFor={`${id}-forward`}>{t("rules.forwardToLabel")}</Label>
                  <Input
                    id={`${id}-forward`}
                    type="email"
                    value={draft.forwardTo ?? ""}
                    onChange={(event) => set({ forwardTo: event.target.value })}
                    required
                    maxLength={320}
                    autoComplete="off"
                  />
                </div>
                <div className="grid gap-2">
                  <Label id={`${id}-send-label`}>{t("rules.sendFromLabel")}</Label>
                  <Select value={draft.accountId ?? ""} onValueChange={(value) => set({ accountId: value })}>
                    <SelectTrigger aria-labelledby={`${id}-send-label`}>
                      <SelectValue placeholder={t("rules.chooseAddress")} />
                    </SelectTrigger>
                    <SelectContent>
                      {domain.addresses.map((address) => (
                        <SelectItem key={address.id} value={address.id}>
                          {address.emailAddress}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <p className="text-xs text-muted-foreground">{t("rules.forwardHint")}</p>
              </>
            )}
            {draft.action === "REJECT" && <p className="text-xs text-muted-foreground">{t("rules.rejectHint")}</p>}
          </fieldset>
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={saving || (draft.action === "FORWARD" && !draft.accountId)}>
              {t("rules.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TryAddress({
  domain,
  addressOf,
}: {
  domain: RoutingDomain;
  addressOf: (id: string | null) => string | null;
}) {
  const t = useTranslations("admin.routing.try");
  const id = useId();
  const [recipient, setRecipient] = useState("");
  const [from, setFrom] = useState("");
  const [subject, setSubject] = useState("");
  const [result, setResult] = useState<RouteResult | null>(null);
  const [failed, setFailed] = useState(false);
  const ruleNumber = useMemo(
    () => new Map(domain.rules.map((rule, index) => [rule.id, index + 1])),
    [domain.rules],
  );

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setFailed(false);
    try {
      const body = await adminApi.tryRoute({ domainId: domain.id, recipient: recipient.trim(), from, subject });
      setResult(body.data);
    } catch {
      setResult(null);
      setFailed(true);
    }
  }

  let answer: string | null = null;
  if (result) {
    const rule = "ruleId" in result && result.ruleId ? ruleNumber.get(result.ruleId) : undefined;
    const by = rule ? t("byRule", { number: rule }) : "";
    if (result.outcome === "unmatched") answer = t("unmatched");
    else if (result.outcome === "reject") answer = t("reject", { by });
    else if (result.outcome === "forward")
      answer = t("forward", { to: result.forwardTo, kept: addressOf(result.accountId) ?? "", by });
    else
      answer = t(result.skipInbox ? "archive" : "deliver", {
        address: addressOf(result.accountId) ?? "",
        via: t(`via.${result.via}`),
        label: result.label ?? "",
        hasLabel: result.label ? "yes" : "no",
        by,
      });
  }

  return (
    <section aria-labelledby="routing-try" className="flex flex-col gap-3">
      <div>
        <h2 id="routing-try" className="text-lg font-semibold">
          {t("title")}
        </h2>
        <p className="text-sm text-muted-foreground">{t("description")}</p>
      </div>
      <form onSubmit={submit} className="grid gap-3 rounded-2xl border bg-card p-5 sm:grid-cols-3">
        <div className="grid gap-2">
          <Label htmlFor={`${id}-recipient`}>{t("recipientLabel")}</Label>
          <Input
            id={`${id}-recipient`}
            value={recipient}
            onChange={(event) => setRecipient(event.target.value)}
            placeholder={`name@${domain.name}`}
            required
            maxLength={320}
            autoComplete="off"
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor={`${id}-from`}>{t("fromLabel")}</Label>
          <Input
            id={`${id}-from`}
            value={from}
            onChange={(event) => setFrom(event.target.value)}
            maxLength={320}
            autoComplete="off"
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor={`${id}-subject`}>{t("subjectLabel")}</Label>
          <Input
            id={`${id}-subject`}
            value={subject}
            onChange={(event) => setSubject(event.target.value)}
            maxLength={200}
            autoComplete="off"
          />
        </div>
        <div className="flex flex-wrap items-center gap-3 sm:col-span-3">
          <Button type="submit" variant="secondary" disabled={!recipient.trim()}>
            {t("check")}
          </Button>
          <p className="text-sm" role="status" aria-live="polite">
            {failed ? t("failed") : answer}
          </p>
        </div>
      </form>
    </section>
  );
}
