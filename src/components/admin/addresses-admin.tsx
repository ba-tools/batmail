"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { AtSign, MoreHorizontal, Plus } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ConfirmPermanentDialog } from "@/components/mail/confirm-dialog";
import { RichTextEditor } from "@/components/compose/rich-text-editor";
import { MailApiError } from "@/components/mail/mail-api";
import { useMailboxData } from "@/components/mail/mailbox-data";
import { AdminPage } from "@/components/admin/admin-page";
import {
  adminApi,
  AdminApiError,
  type AdminAddress,
} from "@/components/admin/admin-api";

export function AddressesAdmin() {
  const t = useTranslations("admin.addresses");
  const { refreshAddresses } = useMailboxData();
  const [addresses, setAddresses] = useState<AdminAddress[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<AdminAddress | null>(null);
  const [retiring, setRetiring] = useState<AdminAddress | null>(null);

  const load = useCallback(() => {
    adminApi
      .addresses()
      .then((body) => {
        setAddresses(body.data ?? []);
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const changed = () => {
    load();
    refreshAddresses();
  };

  async function setActive(address: AdminAddress, isActive: boolean) {
    try {
      await adminApi.updateAddress(address.id, { isActive });
      toast.success(isActive ? t("turnedOn") : t("turnedOff"));
      changed();
    } catch {
      toast.error(t("changeFailed"));
    }
  }

  async function retire(address: AdminAddress) {
    setRetiring(null);
    try {
      await adminApi.retireAddress(address.id);
      toast.success(t("retired", { address: address.emailAddress }));
      changed();
    } catch {
      toast.error(t("changeFailed"));
    }
  }

  return (
    <AdminPage
      title={t("title")}
      description={t("description")}
      actions={
        <Button onClick={() => setCreating(true)}>
          <Plus />
          {t("new")}
        </Button>
      }
    >
      {addresses === null && !failed ? (
        <div className="flex flex-col gap-2" role="status" aria-label={t("loading")}>
          <Skeleton className="h-14" />
          <Skeleton className="h-14" />
        </div>
      ) : failed ? (
        <div className="flex flex-col items-start gap-3 rounded-2xl border bg-card p-5">
          <p className="text-sm">{t("loadFailed")}</p>
          <Button variant="outline" onClick={load}>
            {t("retry")}
          </Button>
        </div>
      ) : addresses!.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed bg-card/50 p-12 text-center">
          <AtSign className="size-6 text-muted-foreground" aria-hidden="true" />
          <p className="font-medium">{t("emptyTitle")}</p>
          <p className="text-sm text-muted-foreground">{t("emptyBody")}</p>
        </div>
      ) : (
        <ul className="divide-y overflow-hidden rounded-2xl border bg-card" aria-label={t("listLabel")}>
          {addresses!.map((address) => (
            <li key={address.id} className="flex items-center gap-3 px-4 py-3">
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium">{address.emailAddress}</span>
                <span className="truncate text-sm text-muted-foreground">
                  {address.displayName || t("noName")}
                </span>
              </div>
              <Badge variant={address.isActive ? "secondary" : "outline"}>
                {address.isActive ? t("active") : t("inactive")}
              </Badge>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" aria-label={t("actionsFor", { address: address.emailAddress })}>
                    <MoreHorizontal />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => setEditing(address)}>{t("editName")}</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void setActive(address, !address.isActive)}>
                    {address.isActive ? t("turnOff") : t("turnOn")}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => setRetiring(address)}>
                    {t("retire")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </li>
          ))}
        </ul>
      )}
      <CreateAddressDialog open={creating} onOpenChange={setCreating} onCreated={changed} />
      <EditNameDialog address={editing} onClose={() => setEditing(null)} onSaved={changed} />
      <ConfirmPermanentDialog
        open={retiring !== null}
        onOpenChange={(open) => !open && setRetiring(null)}
        title={t("retireTitle", { address: retiring?.emailAddress ?? "" })}
        description={t("retireBody")}
        confirmLabel={t("retire")}
        onConfirm={() => retiring && void retire(retiring)}
      />
    </AdminPage>
  );
}

export function CreateAddressDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const t = useTranslations("admin.addresses");
  const [domains, setDomains] = useState<Array<{ id: string; name: string }> | null>(null);
  const [name, setName] = useState("");
  const [domain, setDomain] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    adminApi
      .sendableDomains()
      .then((body) => {
        setDomains(body.domains);
        if (body.domains.length === 1) setDomain(body.domains[0].name);
      })
      .catch(() => setDomains([]));
  }, [open]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await adminApi.createAddress({
        name: name.trim(),
        domain,
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
      });
      toast.success(t("created", { address: `${name.trim()}@${domain}` }));
      setName("");
      setDisplayName("");
      onOpenChange(false);
      onCreated();
    } catch (failure) {
      setError(
        failure instanceof AdminApiError && failure.status === 409
          ? t("exists")
          : failure instanceof AdminApiError && failure.status === 400
            ? t("invalidName")
            : t("createFailed"),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t("newTitle")}</DialogTitle>
            <DialogDescription>{t("newDescription")}</DialogDescription>
          </DialogHeader>
          {domains !== null && domains.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("noDomains")}</p>
          ) : (
            <>
              <div className="grid gap-2">
                <Label htmlFor="new-address-name">{t("addressLabel")}</Label>
                <div className="flex items-center gap-2">
                  <Input
                    id="new-address-name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    autoComplete="off"
                    required
                    maxLength={64}
                    className="flex-1"
                  />
                  <span aria-hidden="true">@</span>
                  <Select value={domain} onValueChange={setDomain}>
                    <SelectTrigger className="flex-1" aria-label={t("domainLabel")}>
                      <SelectValue placeholder={t("chooseDomain")} />
                    </SelectTrigger>
                    <SelectContent>
                      {(domains ?? []).map((entry) => (
                        <SelectItem key={entry.id} value={entry.name}>
                          {entry.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="grid gap-2">
                <Label htmlFor="new-address-display">{t("displayNameLabel")}</Label>
                <Input
                  id="new-address-display"
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  maxLength={120}
                  placeholder={t("displayNameHint")}
                />
              </div>
            </>
          )}
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={saving || !name.trim() || !domain}>
              {t("create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function EditNameDialog({
  address,
  onClose,
  onSaved,
}: {
  address: AdminAddress | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations("admin.addresses");
  const [value, setValue] = useState("");
  const [signature, setSignature] = useState("");
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setValue(address?.displayName ?? "");
    setSignature(address?.signatureHtml ?? "");
  }, [address]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!address) return;
    try {
      await adminApi.updateAddress(address.id, {
        displayName: value.trim(),
        signatureHtml: signature || null,
      });
      toast.success(t("nameSaved"));
      onClose();
      onSaved();
    } catch (error) {
      toast.error(
        error instanceof MailApiError && error.code === "SIGNATURE_TOO_LONG"
          ? t("signatureTooLong")
          : t("changeFailed"),
      );
    }
  }

  return (
    <Dialog open={address !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t("editTitle")}</DialogTitle>
            <DialogDescription>{address?.emailAddress}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="edit-display-name">{t("displayNameLabel")}</Label>
            <Input
              id="edit-display-name"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              maxLength={120}
              autoFocus
            />
          </div>
          <div className="grid gap-2">
            <span className="text-sm font-medium" id="edit-signature-label">
              {t("signatureLabel")}
            </span>
            <p className="text-xs text-muted-foreground" id="edit-signature-hint">
              {t("signatureHint")}
            </p>
            <RichTextEditor
              value={signature}
              onChange={setSignature}
              label={t("signatureLabel")}
              className="h-44 rounded-xl border"
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button type="submit">{t("save")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
