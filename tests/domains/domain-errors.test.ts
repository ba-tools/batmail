import { describe, expect, it } from "vitest";
import messages from "@/messages/en.json";
import {
  DOMAIN_ERROR_CODES,
  dnsRecordPurpose,
  dnsRecordState,
  domainErrorKey,
} from "@/components/admin/domain-errors";

describe("domain errors in plain words", () => {
  it("has a catalogue message for every category the server names", () => {
    for (const code of [...DOMAIN_ERROR_CODES, "REFUSED", "GENERIC"] as const) {
      expect(messages.admin.domains.errors[code], code).toMatch(/\w/);
    }
  });

  it("never shows raw provider text, and falls back to a general message", () => {
    expect(domainErrorKey({ code: "DOMAIN_PROVIDER_PERMISSION_DENIED" })).toBe(
      "DOMAIN_PROVIDER_PERMISSION_DENIED",
    );
    expect(domainErrorKey({ code: "provider said: secret detail" })).toBe("GENERIC");
    expect(domainErrorKey({ code: { secret: "x" } })).toBe("GENERIC");
    expect(domainErrorKey({ status: 403 })).toBe("REFUSED");
  });

  it("names each DNS record's purpose and its found, missing or wrong state", () => {
    expect(dnsRecordPurpose({ providerRecord: "DKIM", type: "TXT", name: "resend._domainkey.x" })).toBe("dkim");
    expect(dnsRecordPurpose({ providerRecord: "SPF", type: "TXT", name: "send.x" })).toBe("spf");
    expect(dnsRecordPurpose({ providerRecord: "SPF", type: "MX", name: "send.x" })).toBe("bounceMx");
    expect(dnsRecordPurpose({ providerRecord: "Receiving", type: "MX", name: "x" })).toBe("receiveMx");
    // A record gone or changed since the provider verified it shows as such.
    expect(dnsRecordState({ status: "VERIFIED", lookupStatus: "MISSING" })).toBe("missing");
    expect(dnsRecordState({ status: "VERIFIED", lookupStatus: "WRONG" })).toBe("wrong");
    expect(dnsRecordState({ status: "VERIFIED", lookupStatus: "FOUND" })).toBe("found");
    expect(dnsRecordState({ status: "VERIFIED" })).toBe("found");
    expect(dnsRecordState({ status: "FAILED" })).toBe("wrong");
    expect(dnsRecordState({ status: "PENDING" })).toBe("missing");
    expect(dnsRecordState({ status: "PENDING", lookupStatus: "FOUND" })).toBe("found");
    expect(dnsRecordState({ status: "PENDING", lookupStatus: "WRONG" })).toBe("wrong");
    expect(dnsRecordState({ status: "FAILED", lookupStatus: "MISSING" })).toBe("missing");
  });
});
