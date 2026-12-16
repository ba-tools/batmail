"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { CircleAlert, RefreshCw } from "lucide-react";
import { AdminPage } from "@/components/admin/admin-page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useMailDates } from "@/components/mail/mail-format";
import {
  ACTIVITY_CATEGORIES,
  type ActivityActorFilter,
  type ActivityCategory,
} from "@/modules/activity/domain/activity-catalog";
import { apiFetch } from "@/platform/http/client-fetch";

type Entry = {
  id: string;
  at: string;
  messageKey: string;
  category: ActivityCategory | null;
  actor: "owner" | "worker" | "system";
  result: "succeeded" | "denied" | "failed";
  count: number;
  name: string | null;
};

type Filters = {
  category: ActivityCategory | "all";
  who: ActivityActorFilter | "anyone";
  problemsOnly: boolean;
};

async function fetchActivity(filters: Filters, cursor: string | null, signal?: AbortSignal) {
  const params = new URLSearchParams({ limit: "50" });
  if (filters.category !== "all") params.set("category", filters.category);
  if (filters.who !== "anyone") params.set("who", filters.who);
  if (filters.problemsOnly) params.set("problems", "1");
  if (cursor) params.set("cursor", cursor);
  const response = await apiFetch(`/api/activity?${params}`, { cache: "no-store", signal });
  if (!response.ok) throw new Error(String(response.status));
  return (await response.json()) as { data: Entry[]; nextCursor: string | null };
}

/** The audit log in plain words: what changed, who changed it, whether it worked. */
export function ActivityAdmin() {
  const t = useTranslations("admin.activity");
  const { fullTime, listTime } = useMailDates();
  const categoryId = useId();
  const whoId = useId();
  const problemsId = useId();
  const [filters, setFilters] = useState<Filters>({ category: "all", who: "anyone", problemsOnly: false });
  const [entries, setEntries] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [loadingMore, setLoadingMore] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetchActivity(filters, null, controller.signal)
      .then((body) => {
        setEntries(body.data);
        setCursor(body.nextCursor);
        setStatus("ready");
      })
      .catch((error: Error) => {
        if (error.name !== "AbortError") setStatus("error");
      });
    return () => controller.abort();
  }, [filters, attempt]);

  const change = (next: Partial<Filters>) => {
    setStatus("loading");
    setFilters((current) => ({ ...current, ...next }));
  };

  const loadMore = useCallback(async () => {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const body = await fetchActivity(filters, cursor);
      setEntries((current) => [...current, ...body.data]);
      setCursor(body.nextCursor);
    } catch {
      setStatus("error");
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, filters]);

  const sentence = (entry: Entry) => {
    const name =
      entry.name ??
      (entry.messageKey.startsWith("managed_address") ? t("someAddress") : t("someDomain"));
    return t(`event.${entry.messageKey}` as "event.other", {
      actor: entry.actor,
      count: entry.count,
      name,
    });
  };

  const filtered = filters.category !== "all" || filters.who !== "anyone" || filters.problemsOnly;

  return (
    <AdminPage title={t("title")} description={t("description")}>
      <div role="group" aria-label={t("filters")} className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <div className="flex items-center gap-2">
          <Label htmlFor={categoryId}>{t("category")}</Label>
          <Select
            value={filters.category}
            onValueChange={(value) => change({ category: value as Filters["category"] })}
          >
            <SelectTrigger id={categoryId} className="min-w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("categories.all")}</SelectItem>
              {ACTIVITY_CATEGORIES.map((category) => (
                <SelectItem key={category} value={category}>
                  {t(`categories.${category}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium" id={whoId}>
            {t("who")}
          </span>
          <ToggleGroup
            type="single"
            variant="outline"
            value={filters.who}
            onValueChange={(value) => value && change({ who: value as Filters["who"] })}
            aria-labelledby={whoId}
          >
            <ToggleGroupItem value="anyone">{t("whoAnyone")}</ToggleGroupItem>
            <ToggleGroupItem value="you">{t("whoYou")}</ToggleGroupItem>
            <ToggleGroupItem value="batmail">{t("whoBatmail")}</ToggleGroupItem>
          </ToggleGroup>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            id={problemsId}
            checked={filters.problemsOnly}
            onCheckedChange={(value) => change({ problemsOnly: value })}
          />
          <Label htmlFor={problemsId}>{t("problemsOnly")}</Label>
        </div>
      </div>

      {status === "loading" ? (
        <div role="status" aria-label={t("loading")} className="flex flex-col gap-2">
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton key={index} className="h-11 w-full" />
          ))}
        </div>
      ) : status === "error" ? (
        <div className="flex flex-col items-center gap-3 py-12 text-center" role="alert">
          <p className="text-sm">{t("loadFailed")}</p>
          <Button
            variant="outline"
            onClick={() => {
              setStatus("loading");
              setAttempt((value) => value + 1);
            }}
          >
            <RefreshCw />
            {t("retry")}
          </Button>
        </div>
      ) : entries.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          {filtered ? t("emptyFiltered") : t("empty")}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <ul aria-label={t("list")} className="flex flex-col divide-y overflow-hidden rounded-2xl border bg-card">
            {entries.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm">
                <span className="min-w-0 flex-1">{sentence(entry)}</span>
                {entry.result !== "succeeded" && (
                  <Badge variant="destructive" className="gap-1">
                    <CircleAlert aria-hidden="true" />
                    {entry.result === "denied" ? t("denied") : t("failed")}
                  </Badge>
                )}
                <time dateTime={entry.at} title={fullTime(entry.at)} className="shrink-0 text-xs text-muted-foreground">
                  {listTime(entry.at)}
                </time>
              </li>
            ))}
          </ul>
          <div className="flex justify-center">
            {cursor ? (
              <Button variant="outline" disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? t("loadingMore") : t("loadMore")}
              </Button>
            ) : (
              <span className="text-xs text-muted-foreground">{t("end")}</span>
            )}
          </div>
        </div>
      )}
    </AdminPage>
  );
}
