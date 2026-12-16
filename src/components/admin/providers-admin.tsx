"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { KeyRound, MoreHorizontal, Plug, Plus } from "lucide-react";
import { toast } from "sonner";
import { DnsTokensSection } from "@/components/admin/dns-tokens-section";
import { KeyHint } from "@/components/admin/key-hint";
import { cn } from "@/lib/utils";
import { ProviderBeta } from "@/components/brand/provider-beta";
import { Badge } from "@/components/ui/badge";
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
import { ConfirmPermanentDialog } from "@/components/mail/confirm-dialog";
import { useMailDates } from "@/components/mail/mail-format";
import { AdminPage } from "@/components/admin/admin-page";
import {
  adminApi,
  AdminApiError,
  type CredentialVersion,
  type ProviderConnection,
  type ProviderName,
} from "@/components/admin/admin-api";
import { providerErrorKey } from "@/components/admin/provider-errors";

function useProviderError() {
  const t = useTranslations("admin.providers.errors");
  return (error: unknown) => {
    const key = providerErrorKey(
      error instanceof AdminApiError ? { code: error.code, status: error.status } : {},
    );
    toast.error(t(key));
  };
}

/** Admin → Providers: the accounts domains receive and send through. */
export function ProvidersAdmin() {
  const t = useTranslations("admin.providers");
  const showError = useProviderError();
  const [connections, setConnections] = useState<ProviderConnection[] | null>(null);
  const [available, setAvailable] = useState<ProviderName[]>([]);
  const [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<ProviderConnection | null>(null);
  const [removing, setRemoving] = useState<ProviderConnection | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    adminApi
      .providers()
      .then((body) => {
        setConnections(body.data ?? []);
        setAvailable(body.available ?? []);
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function act(key: string, work: () => Promise<unknown>, success: string) {
    setBusy(key);
    try {
      await work();
      toast.success(success);
      load();
      return true;
    } catch (error) {
      showError(error);
      return false;
    } finally {
      setBusy(null);
    }
  }

  return (
    <AdminPage
      title={t("title")}
      description={t("description")}
      actions={
        <Button onClick={() => setAdding(true)} disabled={available.length === 0}>
          <Plus />
          {t("add")}
        </Button>
      }
    >
      {connections === null && !failed ? (
        <div className="flex flex-col gap-3" role="status" aria-label={t("loading")}>
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
        </div>
      ) : failed ? (
        <div className="flex flex-col items-start gap-3 rounded-2xl border bg-card p-5">
          <p className="text-sm">{t("loadFailed")}</p>
          <Button variant="outline" onClick={load}>
            {t("retry")}
          </Button>
        </div>
      ) : connections!.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed bg-card/50 p-12 text-center">
          <Plug className="size-6 text-muted-foreground" aria-hidden="true" />
          <p className="font-medium">{t("emptyTitle")}</p>
          <p className="text-sm text-muted-foreground">{t("emptyBody")}</p>
        </div>
      ) : (
        <ul className="flex flex-col gap-3" aria-label={t("listLabel")}>
          {connections!.map((connection) => (
            <li key={connection.id}>
              <ConnectionCard
                connection={connection}
                busy={busy}
                onMakeDefault={() =>
                  void act(
                    `default:${connection.id}`,
                    () => adminApi.updateProvider(connection.id, { makeDefault: true }),
                    t("madeDefault", {
                      name: connection.name,
                      provider: t(`name.${connection.provider}`),
                    }),
                  )
                }
                onRename={() => setRenaming(connection)}
                onRemove={() => setRemoving(connection)}
                onRotate={(secret) =>
                  act(
                    `rotate:${connection.id}`,
                    () => adminApi.rotateProviderKey(connection.id, secret),
                    t("keyRotated"),
                  )
                }
                onRetire={(version) =>
                  void act(
                    `retire:${version.id}`,
                    () => adminApi.retireProviderKey(connection.id, version.id),
                    t("keyRetired"),
                  )
                }
              />
            </li>
          ))}
        </ul>
      )}
      <DnsTokensSection />
      <AddConnectionDialog
        open={adding}
        onOpenChange={setAdding}
        available={available}
        connections={connections ?? []}
        onAdded={load}
      />
      <RenameDialog
        connection={renaming}
        onClose={() => setRenaming(null)}
        onSave={async (name) => {
          if (!renaming) return;
          const done = await act(
            `rename:${renaming.id}`,
            () => adminApi.updateProvider(renaming.id, { name }),
            t("renamed"),
          );
          if (done) setRenaming(null);
        }}
      />
      <ConfirmPermanentDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={t("removeTitle", { name: removing?.name ?? "" })}
        description={t("removeBody")}
        confirmLabel={t("remove")}
        onConfirm={() => {
          const connection = removing;
          setRemoving(null);
          if (connection) {
            void act(
              `remove:${connection.id}`,
              () => adminApi.removeProvider(connection.id),
              t("removed", { name: connection.name }),
            );
          }
        }}
      />
    </AdminPage>
  );
}

function ConnectionCard({
  connection,
  busy,
  onMakeDefault,
  onRename,
  onRemove,
  onRotate,
  onRetire,
}: {
  connection: ProviderConnection;
  busy: string | null;
  onMakeDefault: () => void;
  onRename: () => void;
  onRemove: () => void;
  onRotate: (secret: string) => Promise<boolean>;
  onRetire: (version: CredentialVersion) => void;
}) {
  const t = useTranslations("admin.providers");
  const { fullTime } = useMailDates();
  const [newKey, setNewKey] = useState("");
  // An SES key is replaced by a new access key id and secret together.
  const [newKeyId, setNewKeyId] = useState("");
  const ses = connection.provider === "ses";
  const [revoking, setRevoking] = useState<CredentialVersion | null>(null);
  const retiring = connection.key.versions.filter((version) => version.status === "RETIRING");
  const inUse = connection.domains.length > 0;

  return (
    <article className="flex flex-col gap-4 rounded-2xl border bg-card p-5" aria-labelledby={`connection-${connection.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={`connection-${connection.id}`} className="min-w-0 flex-1 truncate text-base font-semibold">
          {connection.name}
        </h2>
        <Badge variant="secondary">{t(`name.${connection.provider}`)}</Badge>
        {connection.isDefault && (
          <Badge variant="outline" className="border-success/40 text-success">
            {t("default")}
          </Badge>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={t("actionsFor", { name: connection.name })}>
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {!connection.isDefault && (
              <DropdownMenuItem onSelect={onMakeDefault} disabled={busy !== null}>
                {t("makeDefault")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={onRename}>{t("rename")}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={inUse || busy !== null}
              onSelect={onRemove}
            >
              {t("remove")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="flex flex-col gap-1.5">
        <h3 className="text-sm text-muted-foreground">{t("capabilitiesLabel")}</h3>
        <ul className="flex flex-wrap gap-1.5">
          {connection.capabilities.map((capability) => (
            <li key={capability}>
              <Badge variant="outline">{t(`capability.${capability}`)}</Badge>
            </li>
          ))}
        </ul>
      </div>

      <div className="flex flex-col gap-1.5">
        <h3 className="text-sm text-muted-foreground">{t("domainsTitle")}</h3>
        {inUse ? (
          <ul className="flex flex-col gap-0.5 text-sm">
            {connection.domains.map((domain) => (
              <li key={domain.id}>
                {t(
                  `domainUse.${domain.receiving && domain.sending ? "both" : domain.receiving ? "receiving" : "sending"}`,
                  { domain: domain.name },
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm">{t("noDomains")}</p>
        )}
        {inUse && <p className="text-xs text-muted-foreground">{t("inUse")}</p>}
      </div>

      <section className="flex flex-col gap-2">
        <h3 className="flex items-center gap-2 font-medium">
          <KeyRound className="size-4" aria-hidden="true" />
          {t("keyTitle")}
        </h3>
        {/* Only enough of a saved key to recognise it by is ever shown. */}
        <p className="text-sm text-muted-foreground">
          {connection.key.checkedAt
            ? t("keySaved", { time: fullTime(connection.key.checkedAt) })
            : t("keySavedUnchecked")}
          {connection.key.hint ? <> · <KeyHint hint={connection.key.hint} /></> : null}
        </p>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!newKey.trim() || (ses && !newKeyId.trim())) return;
            const secret = ses
              ? JSON.stringify({ accessKeyId: newKeyId.trim(), secretAccessKey: newKey.trim() })
              : newKey.trim();
            if (await onRotate(secret)) {
              setNewKey("");
              setNewKeyId("");
            }
          }}
        >
          {ses && (
            <div className="grid min-w-[14rem] flex-1 gap-1.5">
              <Label htmlFor={`rotate-id-${connection.id}`}>{t("accessKeyId")}</Label>
              <Input
                id={`rotate-id-${connection.id}`}
                autoComplete="off"
                value={newKeyId}
                onChange={(event) => setNewKeyId(event.target.value)}
              />
            </div>
          )}
          <div className="grid min-w-[14rem] flex-1 gap-1.5">
            <Label htmlFor={`rotate-${connection.id}`}>{ses ? t("newSesSecret") : t("newKey")}</Label>
            <Input
              id={`rotate-${connection.id}`}
              type="password"
              autoComplete="off"
              value={newKey}
              onChange={(event) => setNewKey(event.target.value)}
            />
          </div>
          <Button
            type="submit"
            variant="outline"
            disabled={busy !== null || !newKey.trim() || (ses && !newKeyId.trim())}
          >
            {t("replaceKey")}
          </Button>
        </form>
        {retiring.length > 0 && (
          <ul className="flex flex-col gap-2">
            {retiring.map((version) => (
              <li key={version.id} className="flex flex-wrap items-center gap-2 rounded-md bg-muted/60 p-2 text-sm">
                <span className="flex-1">
                  {t("oldKey", { time: fullTime(version.retiringAt ?? version.activatedAt) })}
                  {version.keyHint ? <> · <KeyHint hint={version.keyHint} /></> : null}
                </span>
                <Button size="sm" variant="outline" onClick={() => setRevoking(version)}>
                  {t("revoked")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <ConfirmPermanentDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        title={t("retireKeyTitle")}
        description={t("retireKeyBody")}
        confirmLabel={t("retireKey")}
        onConfirm={() => {
          if (revoking) onRetire(revoking);
          setRevoking(null);
        }}
      />
    </article>
  );
}

export function AddConnectionDialog({
  open,
  onOpenChange,
  available,
  connections,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  available: ProviderName[];
  connections: ProviderConnection[];
  onAdded: () => void;
}) {
  const t = useTranslations("admin.providers");
  const showError = useProviderError();
  const [provider, setProvider] = useState<ProviderName | "">("");
  const [name, setName] = useState("");
  const [secret, setSecret] = useState("");
  const [accountId, setAccountId] = useState("");
  const [region, setRegion] = useState("");
  const [makeDefault, setMakeDefault] = useState(false);
  const [saving, setSaving] = useState(false);
  const chosen = provider || available[0] || "";
  const firstOfProvider = !connections.some((connection) => connection.provider === chosen);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!chosen) return;
    setSaving(true);
    try {
      const created = await adminApi.addProvider({
        provider: chosen,
        name: name.trim(),
        // A Cloudflare key is the account and its token together.
        // An SES key is its access key id, secret and region together.
        secret:
          chosen === "cloudflare"
            ? JSON.stringify({ accountId: accountId.trim(), apiToken: secret.trim() })
            : chosen === "ses"
              ? JSON.stringify({
                  accessKeyId: accountId.trim(),
                  secretAccessKey: secret.trim(),
                  region: region.trim().toLowerCase(),
                })
              : secret.trim(),
        makeDefault: makeDefault || undefined,
      });
      toast.success(t("added", { name: created.data.name }));
      setName("");
      setSecret("");
      setAccountId("");
      setRegion("");
      setMakeDefault(false);
      onOpenChange(false);
      onAdded();
    } catch (error) {
      showError(error);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t("addTitle")}</DialogTitle>
            <DialogDescription>{t("addDescription")}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="new-connection-provider">{t("provider")}</Label>
            <Select value={chosen} onValueChange={(value) => setProvider(value as ProviderName)}>
              <SelectTrigger id="new-connection-provider" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {available.map((item) => (
                  <SelectItem key={item} value={item}>
                    {t(`name.${item}`)} <ProviderBeta provider={item} />
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="new-connection-name">{t("connectionName")}</Label>
            <Input
              id="new-connection-name"
              value={name}
              maxLength={80}
              placeholder={t("connectionNameHint")}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              required
            />
          </div>
          {chosen === "cloudflare" && (
            <div className="grid gap-2">
              <Label htmlFor="new-connection-account">{t("accountId")}</Label>
              <Input
                id="new-connection-account"
                value={accountId}
                onChange={(event) => setAccountId(event.target.value)}
                placeholder={t("accountIdHint")}
                autoComplete="off"
                required
              />
            </div>
          )}
          {chosen === "ses" && (
            <>
              <div className="grid gap-2">
                <Label htmlFor="new-connection-access-key">{t("accessKeyId")}</Label>
                <Input
                  id="new-connection-access-key"
                  value={accountId}
                  onChange={(event) => setAccountId(event.target.value)}
                  placeholder={t("accessKeyIdHint")}
                  autoComplete="off"
                  required
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="new-connection-region">{t("region")}</Label>
                <Input
                  id="new-connection-region"
                  value={region}
                  onChange={(event) => setRegion(event.target.value)}
                  placeholder={t("regionHint")}
                  autoComplete="off"
                  required
                />
                <p className="text-xs text-muted-foreground">{t("sesRegionHint")}</p>
              </div>
            </>
          )}
          {chosen && (
            <div className="grid gap-2">
              <Label htmlFor="new-connection-secret">{t(`secret.${chosen}`)}</Label>
              <Input
                id="new-connection-secret"
                type="password"
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                autoComplete="off"
                required
              />
              {chosen === "cloudflare" && (
                <p className="text-xs text-muted-foreground">{t("cloudflareTokenHint")}</p>
              )}
              {chosen === "ses" && <p className="text-xs text-muted-foreground">{t("sesKeyHint")}</p>}
            </div>
          )}
          {firstOfProvider ? (
            <p className="text-xs text-muted-foreground">{t("firstIsDefault")}</p>
          ) : (
            <label className="flex items-start gap-2 text-sm">
              <Checkbox checked={makeDefault} onCheckedChange={(value) => setMakeDefault(value === true)} />
              <span>{t("makeDefaultOnAdd")}</span>
            </label>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t("cancel")}
            </Button>
            <Button
              type="submit"
              className={cn(saving && "cursor-progress")}
              disabled={
                saving ||
                !chosen ||
                !name.trim() ||
                secret.trim().length < 8 ||
                (chosen === "cloudflare" && !accountId.trim()) ||
                (chosen === "ses" && (!accountId.trim() || !region.trim()))
              }
            >
              {t("addAction")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RenameDialog({
  connection,
  onClose,
  onSave,
}: {
  connection: ProviderConnection | null;
  onClose: () => void;
  onSave: (name: string) => Promise<void>;
}) {
  const t = useTranslations("admin.providers");
  return (
    <Dialog open={connection !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("renameTitle")}</DialogTitle>
        </DialogHeader>
        {connection && (
          <RenameForm key={connection.id} initial={connection.name} onClose={onClose} onSave={onSave} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function RenameForm({
  initial,
  onClose,
  onSave,
}: {
  initial: string;
  onClose: () => void;
  onSave: (name: string) => Promise<void>;
}) {
  const t = useTranslations("admin.providers");
  const [name, setName] = useState(initial);
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (name.trim()) void onSave(name.trim());
      }}
    >
      <div className="grid gap-2">
        <Label htmlFor="rename-connection">{t("connectionName")}</Label>
        <Input
          id="rename-connection"
          value={name}
          maxLength={80}
          onChange={(event) => setName(event.target.value)}
          autoComplete="off"
          required
        />
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {t("cancel")}
        </Button>
        <Button type="submit" disabled={!name.trim()}>
          {t("save")}
        </Button>
      </DialogFooter>
    </form>
  );
}
