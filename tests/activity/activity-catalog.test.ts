import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTranslator } from "use-intl/core";
import messages from "@/messages/en.json";
import {
  ACTIVITY_CATEGORIES,
  KNOWN_ACTIONS,
  activityMessageKey,
  categoryOf,
} from "@/modules/activity/domain/activity-catalog";

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "generated" ? [] : sourceFiles(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** Every audit action the app writes: literal names, and the bulk family. */
function writtenActions(): string[] {
  const found = new Set<string>();
  for (const file of sourceFiles(path.resolve("src"))) {
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes("AuditEvent") && !text.includes("audit")) continue;
    // The whole `action:` expression, so `cond ? "a.b" : "a.c"` counts both names.
    for (const line of text.matchAll(/\baction: ([^,\n]+)/g)) {
      for (const match of line[1].matchAll(/"([a-z_]+(?:\.[a-zA-Z_]+)+)"/g)) found.add(match[1]);
    }
  }
  return [...found];
}

const t = createTranslator({ locale: "en", messages, namespace: "admin.activity" });

describe("the Activity screen's words", () => {
  it("says every action the app records in plain words, in a category", () => {
    const written = writtenActions();
    expect(written.length).toBeGreaterThan(60);
    const missing = written.filter((action) => !KNOWN_ACTIONS.has(action));
    expect(missing).toEqual([]);
    for (const action of KNOWN_ACTIONS) {
      expect(categoryOf(action), action).not.toBeNull();
    }
  });

  it("has a catalogue sentence for every known action, for every actor and count", () => {
    for (const action of KNOWN_ACTIONS) {
      const key = activityMessageKey(action);
      for (const actor of ["owner", "worker", "system"]) {
        for (const count of [0, 1, 3]) {
          const text = t(`event.${key}` as "event.other", { actor, count, name: "example.com" });
          expect(text, action).not.toMatch(/[{}]/);
          expect(text.length, action).toBeGreaterThan(5);
        }
      }
    }
  });

  it("speaks to the owner as you, and names Batmail for its own work", () => {
    expect(
      t("event.mail_bulk_archive" as "event.other", { actor: "owner", count: 3, name: "" }),
    ).toBe("You archived 3 messages");
    expect(
      t("event.domain_create" as "event.other", { actor: "system", count: 1, name: "example.com" }),
    ).toBe("Batmail added the domain example.com");
  });

  it("falls back to a neutral sentence for an action it doesn't know", () => {
    expect(activityMessageKey("something.new")).toBe("other");
    expect(t("event.other")).toBe("Something changed");
  });

  it("names every category", () => {
    for (const category of ACTIVITY_CATEGORIES) {
      expect(t(`categories.${category}`)).not.toContain("categories.");
    }
  });
});
