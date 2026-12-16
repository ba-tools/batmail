"use client";

import { useCallback } from "react";
import { useFormatter } from "next-intl";

function sameDay(a: Date, b: Date) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** Locale-aware mail times in the reader's time zone. */
export function useMailDates() {
  const format = useFormatter();

  const listTime = useCallback(
    (iso: string) => {
      const date = new Date(iso);
      const now = new Date();
      if (sameDay(date, now)) {
        return format.dateTime(date, { hour: "numeric", minute: "2-digit" });
      }
      if (date.getFullYear() === now.getFullYear()) {
        return format.dateTime(date, { month: "short", day: "numeric" });
      }
      return format.dateTime(date, {
        year: "numeric",
        month: "short",
        day: "numeric",
      });
    },
    [format],
  );

  const fullTime = useCallback(
    (iso: string) =>
      format.dateTime(new Date(iso), {
        weekday: "short",
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
    [format],
  );

  /** "2 days ago", beside the full date in the reading pane. */
  const relativeTime = useCallback(
    (iso: string) => format.relativeTime(new Date(iso), new Date()),
    [format],
  );

  return { listTime, fullTime, relativeTime };
}

/** Bytes as "12 KB" in the reader's locale. */
export function useByteSize() {
  const format = useFormatter();
  return useCallback(
    (bytes: number | null) => {
      if (bytes === null) return null;
      if (bytes < 1024) {
        return format.number(bytes, { style: "unit", unit: "byte", unitDisplay: "short" });
      }
      if (bytes < 1024 * 1024) {
        return format.number(Math.round(bytes / 1024), {
          style: "unit",
          unit: "kilobyte",
          unitDisplay: "short",
        });
      }
      return format.number(bytes / 1024 / 1024, {
        style: "unit",
        unit: "megabyte",
        unitDisplay: "short",
        maximumFractionDigits: 1,
      });
    },
    [format],
  );
}

/** The plain-words delivery state for a sent message. */
export type DeliveryWord =
  | "queued"
  | "sending"
  | "sent"
  | "delivered"
  | "delayed"
  | "bounced"
  | "complained"
  | "failed"
  | "cancelled"
  | "review";

export function deliveryWord(status: string): DeliveryWord {
  switch (status) {
    case "QUEUED":
      return "queued";
    case "SENDING":
      return "sending";
    case "ACCEPTED":
      return "sent";
    case "DELIVERED":
      return "delivered";
    case "DELAYED":
      return "delayed";
    case "BOUNCED":
      return "bounced";
    case "COMPLAINED":
      return "complained";
    case "CANCELLED":
      return "cancelled";
    case "UNKNOWN_REQUIRES_REVIEW":
      return "review";
    default:
      return "failed";
  }
}

export function deliveryTone(
  word: DeliveryWord,
): "neutral" | "good" | "warning" | "bad" {
  if (word === "sent" || word === "delivered") return "good";
  if (word === "queued" || word === "sending" || word === "cancelled") {
    return "neutral";
  }
  if (word === "delayed" || word === "review") return "warning";
  return "bad";
}
