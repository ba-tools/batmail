"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { LogIn } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/platform/http/client-fetch";
import { safeNextPath } from "@/platform/session/domain/next-path";

export function SignInForm({ next }: { next?: string }) {
  const t = useTranslations("login");
  const router = useRouter();
  const [accessKey, setAccessKey] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    try {
      const response = await apiFetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessKey: accessKey.trim() }),
      });
      if (response.status === 204) {
        router.replace(safeNextPath(next));
        router.refresh();
        return;
      }
      // Named by category, never the raw server message.
      toast.error(
        response.status === 401 ? t("wrongKey") : response.status === 429 ? t("rateLimited") : t("failed"),
      );
    } catch {
      toast.error(t("failed"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="grid gap-4">
      <div className="grid gap-1.5">
        <Label htmlFor="access-key">{t("accessKey")}</Label>
        <Input
          id="access-key"
          name="accessKey"
          type="password"
          autoComplete="current-password"
          required
          value={accessKey}
          onChange={(event) => setAccessKey(event.target.value)}
        />
        <p className="text-xs text-muted-foreground">{t("accessKeyHint")}</p>
      </div>
      <Button type="submit" disabled={submitting} className="h-10">
        <LogIn />
        {submitting ? t("signingIn") : t("signIn")}
      </Button>
    </form>
  );
}
