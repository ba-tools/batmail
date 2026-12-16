import { describe, expect, it, vi } from "vitest";
import type { Resend } from "resend";
import { ResendDomainProvider } from "@/platform/email-providers/resend/resend-domain-provider";

// removing a domain is tried again after a failure, so a Resend domain
// or webhook that is already gone counts as removed; any other failure is
// reported.
function resendWith(error: { name: string; statusCode: number | null } | null) {
  const answer = async () => ({ data: error ? null : { id: "x" }, error });
  return {
    domains: { remove: vi.fn(answer), update: vi.fn(answer) },
    webhooks: { remove: vi.fn(answer) },
  } as unknown as Resend;
}

describe("Resend teardown when removing a domain", () => {
  it("treats a domain or webhook that is already gone as removed", async () => {
    const provider = new ResendDomainProvider(resendWith({ name: "not_found", statusCode: 404 }));
    await expect(provider.removeDomain("rd-1")).resolves.toBeUndefined();
    await expect(provider.removeWebhook("wh-1")).resolves.toBeUndefined();
    // Giving an adopted domain back.
    await expect(
      provider.releaseDomain("rd-1", { sendingEnabled: true, receivingEnabled: false }),
    ).resolves.toBeUndefined();
  });

  it("gives an adopted domain back with the directions it had", async () => {
    const resend = resendWith(null);
    await new ResendDomainProvider(resend).releaseDomain("rd-1", { sendingEnabled: true, receivingEnabled: false });
    expect(resend.domains.update).toHaveBeenCalledWith({
      id: "rd-1",
      capabilities: { sending: "enabled", receiving: "disabled" },
    });
  });

  it("reports any other failure, so the removal stays unfinished", async () => {
    const provider = new ResendDomainProvider(resendWith({ name: "application_error", statusCode: 500 }));
    await expect(provider.removeDomain("rd-1")).rejects.toMatchObject({ retryable: true });
    await expect(provider.removeWebhook("wh-1")).rejects.toMatchObject({ retryable: true });
    await expect(
      provider.releaseDomain("rd-1", { sendingEnabled: false, receivingEnabled: false }),
    ).rejects.toMatchObject({ retryable: true });
  });
});

// SES teardown proves its receipt rule is off; a key that
// can't read the rule set leaves the removal unfinished instead.
import { SesDomainSetup, type SesClients } from "@/platform/email-providers/ses/ses-adapter";
import type { SesCredential } from "@/platform/email-providers/ses/ses-credential";
import { awsError, fakeAws } from "./support/fake-aws";

const sesCredential: SesCredential = {
  accessKeyId: "AKIAUNITEXAMPLE00009",
  secretAccessKey: "unit-secret-access-key-not-real",
  region: "eu-west-1",
  accountId: "123456789012",
};

function denyRuleSetRead(clients: SesClients): SesClients {
  const ses = {
    send: async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === "DescribeActiveReceiptRuleSetCommand") throw awsError("AccessDenied", 403);
      return (clients.ses as unknown as { send: (c: unknown) => Promise<unknown> }).send(command);
    },
  };
  return { ...clients, ses } as unknown as SesClients;
}

describe("SES teardown when removing a domain", () => {
  const domain = "example.org";

  it("turns its rule off and confirms it", async () => {
    const aws = fakeAws();
    const setup = new SesDomainSetup(aws.clients, sesCredential, async () => []);
    await setup.createDomain(domain, { receivingEnabled: true, sendingEnabled: true });
    await expect(setup.removeDomain(domain)).resolves.toBeUndefined();
    expect(aws.world.rules[0]?.Enabled).toBe(false);
  });

  it("stays unfinished when the key can't read the rule set, leaving the rule as it was", async () => {
    const aws = fakeAws();
    await new SesDomainSetup(aws.clients, sesCredential, async () => []).createDomain(domain, {
      receivingEnabled: true,
      sendingEnabled: true,
    });
    const denied = new SesDomainSetup(denyRuleSetRead(aws.clients), sesCredential, async () => []);
    await expect(denied.removeDomain(domain)).rejects.toMatchObject({ code: "SES_RECEIVING_PERMISSION_DENIED" });
    expect(aws.world.rules[0]?.Enabled).toBe(true);
    // With the permission back, it finishes.
    await expect(new SesDomainSetup(aws.clients, sesCredential, async () => []).removeDomain(domain)).resolves.toBeUndefined();
    expect(aws.world.rules[0]?.Enabled).toBe(false);
  });

  it("doesn't ask about rules in a region that can't receive", async () => {
    const aws = fakeAws();
    const sendingOnly = { ...sesCredential, region: "eu-central-2" };
    const setup = new SesDomainSetup(aws.clients, sendingOnly, async () => []);
    await setup.configureDomainCapabilities(domain, { receivingEnabled: false, sendingEnabled: true });
    await expect(setup.removeDomain(domain)).resolves.toBeUndefined();
    expect(aws.calls.some((call) => call.name === "DescribeActiveReceiptRuleSet")).toBe(false);
  });
});
