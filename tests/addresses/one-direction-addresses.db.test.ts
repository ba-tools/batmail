/**
 * Found checking against a real Cloudflare account: a domain that
 * receives through a provider and sends with none could get no
 * addresses, so its mail had nowhere to go. An address needs a domain that
 * receives or sends, or one set up to while its DNS records are checked.
 */
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

import { prisma } from "@/platform/db/prisma";
import {
  ManagedAddressDomainNotFoundError,
  createManagedAddress,
} from "@/modules/addresses/infrastructure/managed-addresses";
import { testContext } from "../support/context";

describe("addresses on a domain that serves one direction", () => {
  const run = crypto.randomBytes(4).toString("hex");
  const domain = (name: string, flags: { verified: boolean; receivingEnabled: boolean; sendingEnabled: boolean }) =>
    prisma.domain.create({ data: { name: `${name}-${run}.example.com`, ...flags } });

  it("makes addresses on a receive-only and a send-only domain", async () => {
    const receives = await domain("receives", { verified: true, receivingEnabled: true, sendingEnabled: false });
    const sends = await domain("sends", { verified: true, receivingEnabled: false, sendingEnabled: true });
    for (const { name } of [receives, sends]) {
      const address = await createManagedAddress(testContext(), { localpart: "hello", domain: name });
      expect(address.emailAddress).toBe(`hello@${name}`);
    }
  });

  it("makes one, with its signature, on a domain set up with a provider but not verified yet", async () => {
    const connection = await prisma.providerConnection.create({
      data: { provider: "resend", name: `Resend ${run}` },
    });
    const { name } = await prisma.domain.create({
      data: { name: `pending-${run}.example.com`, receivingConnectionId: connection.id },
    });
    const address = await createManagedAddress(testContext(), {
      localpart: "hello",
      domain: name,
      signatureHtml: "<p>Jane</p>",
    });
    expect(address).toMatchObject({ emailAddress: `hello@${name}`, displayName: "hello", signatureHtml: "<p>Jane</p>" });
  });

  it("still refuses a domain with no provider or that serves neither direction", async () => {
    const unverified = await domain("unverified", { verified: false, receivingEnabled: true, sendingEnabled: true });
    const idle = await domain("idle", { verified: true, receivingEnabled: false, sendingEnabled: false });
    for (const { name } of [unverified, idle]) {
      await expect(createManagedAddress(testContext(), { localpart: "hello", domain: name })).rejects.toBeInstanceOf(
        ManagedAddressDomainNotFoundError,
      );
    }
  });
});
