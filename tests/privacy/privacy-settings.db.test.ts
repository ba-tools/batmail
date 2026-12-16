/**
 * The remote-content default: blocked until changed, changed in one place,
 * audited without content, and announced to open browsers. Runs on the
 * throwaway loopback Postgres of the guarded migration validation.
 */
import { describe, expect, it } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

import { prisma } from "@/platform/db/prisma";
import { getPrivacySettings, updatePrivacySettings } from "@/modules/privacy";
import { testContext } from "../support/context";

describe("privacy settings", () => {
  it("blocks remote content until the owner changes it, and audits each change once", async () => {
    const ctx = testContext();
    expect(await getPrivacySettings(ctx)).toEqual({ remoteContent: "block" });

    expect(await updatePrivacySettings(ctx, { remoteContent: "load" })).toEqual({ remoteContent: "load" });
    expect(await getPrivacySettings(ctx)).toEqual({ remoteContent: "load" });
    // The same choice again changes nothing and isn't recorded twice.
    await updatePrivacySettings(ctx, { remoteContent: "load" });
    expect(await prisma.privacySettings.count()).toBe(1);

    await updatePrivacySettings(ctx, { remoteContent: "block" });
    expect(await getPrivacySettings(ctx)).toEqual({ remoteContent: "block" });

    const events = await prisma.auditEvent.findMany({
      where: { action: "privacy.remote_content_default.update" },
      orderBy: { createdAt: "asc" },
    });
    expect(events.map((event) => event.safeMetadata)).toEqual([
      { remoteContent: "load" },
      { remoteContent: "block" },
    ]);
    expect(events.every((event) => event.actorType === "OWNER")).toBe(true);
  });
});
