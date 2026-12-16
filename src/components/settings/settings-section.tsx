"use client";

import { useCallback, useEffect, useId, useRef } from "react";
import { subscribe } from "@/platform/live-updates/client";
import { SOURCE_URL } from "@/platform/config/version";

/**
 * The frame of one settings section: a heading, a one-line purpose, the
 * content. `badge` sits beside the heading (a Cloud badge, for example).
 */
export function SettingsSection({
  title,
  description,
  badge,
  children,
  testId,
}: {
  title: string;
  description: string;
  badge?: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      data-testid={testId}
      className="flex flex-col gap-4 rounded-lg border p-4 sm:p-5"
    >
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id={id} className="text-base font-semibold">
            {title}
          </h2>
          {badge}
        </div>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </section>
  );
}

/** A page of the public docs. */
export function docsUrl(page: string) {
  return `${SOURCE_URL}/blob/main/docs/${page}`;
}

/** Loads now and again whenever the server says settings changed (or after a reconnect). */
export function useSettingsData(load: () => Promise<void>) {
  const latest = useRef(load);
  useEffect(() => {
    latest.current = load;
  }, [load]);
  const run = useCallback(() => void latest.current(), []);
  useEffect(() => {
    const initial = window.setTimeout(run, 0);
    const stop = subscribe((change) => {
      if (change.topic === null || change.topic === "settings") run();
    });
    return () => {
      window.clearTimeout(initial);
      stop();
    };
  }, [run]);
  return run;
}

/** Bytes in plain units. */
export function sizeParts(bytes: number): { key: "bytes" | "kilobytes" | "megabytes" | "gigabytes"; size: string } {
  if (bytes < 1024) return { key: "bytes", size: String(bytes) };
  if (bytes < 1024 ** 2) return { key: "kilobytes", size: (bytes / 1024).toFixed(1) };
  if (bytes < 1024 ** 3) return { key: "megabytes", size: (bytes / 1024 ** 2).toFixed(1) };
  return { key: "gigabytes", size: (bytes / 1024 ** 3).toFixed(2) };
}
