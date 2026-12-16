import { describe, expect, it, vi } from "vitest";
import type { Resend } from "resend";
import type { S3Client } from "@aws-sdk/client-s3";
import { ResendDomainProvider } from "@/platform/email-providers/resend/resend-domain-provider";
import { SesDomainSetup } from "@/platform/email-providers/ses/ses-adapter";
import { sesDropBoxBucket, sesDropBoxPrefix, sesResourceName } from "@/platform/email-providers/ses/ses-credential";
import type { SesCredential } from "@/platform/email-providers/ses/ses-credential";
import { CloudflareDomainSetup } from "@/platform/email-providers/cloudflare/cloudflare-adapter";
import { CloudflareApi } from "@/platform/email-providers/cloudflare/cloudflare-api";
import { relayDomainKey, relayScriptName } from "@/platform/email-providers/cloudflare/relay-worker";
import { fakeAws } from "./support/fake-aws";

// removing a domain deletes what batmail made at each
// provider only for it, and its mail still waiting there; the provider's own
// domain goes only when the owner left it ticked. Already gone is done.

const sesCredential: SesCredential = {
  accessKeyId: "AKIAUNITEXAMPLE00009",
  secretAccessKey: "unit-secret-access-key-not-real",
  region: "eu-west-1",
  accountId: "123456789012",
};

describe("SES teardown when removing a domain", () => {
  const domain = "example.org";

  async function installed() {
    const aws = fakeAws();
    const setup = new SesDomainSetup(aws.clients, sesCredential, async () => []);
    await setup.createDomain(domain, { receivingEnabled: true, sendingEnabled: true });
    await setup.configureWebhook({ providerDomainId: domain });
    aws.world.objects.set(
      sesDropBoxBucket(sesCredential),
      new Set([`${sesDropBoxPrefix(domain)}one.eml`, `${sesDropBoxPrefix(domain)}two.eml`, `${sesDropBoxPrefix("other.org")}keep.eml`]),
    );
    return { aws, setup };
  }

  it("deletes its rule, configuration set, topic, queue and waiting files, and nothing shared", async () => {
    const { aws, setup } = await installed();
    const name = sesResourceName(domain);
    expect(aws.world.configurationSets.has(name)).toBe(true);
    expect(aws.world.topics.has(name)).toBe(true);
    expect(aws.world.queues.has(name)).toBe(true);
    expect(aws.world.rules.some((rule) => rule.Name === name)).toBe(true);
    await setup.removeOwnResources(domain);
    expect(aws.world.rules.some((rule) => rule.Name === name)).toBe(false);
    expect(aws.world.configurationSets.has(name)).toBe(false);
    expect(aws.world.topics.has(name)).toBe(false);
    expect(aws.world.queues.has(name)).toBe(false);
    // Another domain's mail in the shared drop box stays, and so does the box.
    expect([...aws.world.objects.get(sesDropBoxBucket(sesCredential))!]).toEqual([
      `${sesDropBoxPrefix("other.org")}keep.eml`,
    ]);
    // The identity stays unless ticked.
    expect(aws.world.identity).not.toBeNull();
    // A retry finds everything gone already.
    await expect(setup.removeOwnResources(domain)).resolves.toBeUndefined();
  });

  it("deletes the SES identity only when asked, and a missing one counts as deleted", async () => {
    const { aws, setup } = await installed();
    await setup.deleteProviderDomain(domain);
    expect(aws.world.identity).toBeNull();
    await expect(setup.deleteProviderDomain(domain)).resolves.toBeUndefined();
  });

  it("has no files to delete when the drop box was never made", async () => {
    const { aws, setup } = await installed();
    aws.world.objects.clear();
    await expect(setup.removeOwnResources(domain)).resolves.toBeUndefined();
  });
});

describe("Cloudflare teardown when removing a domain", () => {
  const accountId = "a".repeat(32);
  const zoneId = "b".repeat(32);
  const credential = { accountId, apiToken: "cf-token-value-0123456789", tokenId: "c".repeat(32) };
  const domain = "example.com";
  const script = relayScriptName(domain);

  function cloudflare(catchAllWorker: string) {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace("/client/v4", "");
      const method = init?.method ?? "GET";
      calls.push({ method, path, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      if (method === "GET" && path === `/zones/${zoneId}/email/routing/rules/catch_all`) {
        return json({
          success: true,
          errors: [],
          result: { enabled: true, matchers: [{ type: "all" }], actions: [{ type: "worker", value: [catchAllWorker] }] },
        });
      }
      if (method === "PUT" && path === `/zones/${zoneId}/email/routing/rules/catch_all`) {
        return json({ success: true, errors: [], result: {} });
      }
      // The relay was deleted already.
      return json({ success: false, errors: [{ code: 10007 }] }, 404);
    }) as typeof fetch;
    const files = new Set([`domains/${relayDomainKey(domain)}/one.eml`, `domains/${relayDomainKey("other.example")}/keep.eml`]);
    const s3 = {
      send: vi.fn(async (command: { constructor: { name: string }; input: { Prefix?: string; Key?: string } }) => {
        if (command.constructor.name === "ListObjectsV2Command") {
          return { Contents: [...files].filter((key) => key.startsWith(command.input.Prefix!)).map((Key) => ({ Key })) };
        }
        files.delete(command.input.Key!);
        return {};
      }),
    } as unknown as S3Client;
    const setup = new CloudflareDomainSetup(new CloudflareApi(credential, fetchImpl), () => s3);
    return { calls, files, setup };
  }

  it("turns off its own catch-all, deletes its relay and the domain's waiting files", async () => {
    const { calls, files, setup } = cloudflare(script);
    await setup.removeOwnResources(`${zoneId}:${domain}`);
    expect(calls).toContainEqual({
      method: "PUT",
      path: `/zones/${zoneId}/email/routing/rules/catch_all`,
      body: { enabled: false, matchers: [{ type: "all" }], actions: [{ type: "drop" }] },
    });
    expect(calls.some((call) => call.method === "DELETE" && call.path === `/accounts/${accountId}/workers/scripts/${script}`)).toBe(true);
    expect([...files]).toEqual([`domains/${relayDomainKey("other.example")}/keep.eml`]);
  });

  it("leaves a catch-all that routes somewhere else alone", async () => {
    const { calls, setup } = cloudflare("someone-elses-worker");
    await setup.removeOwnResources(`${zoneId}:${domain}`);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });
});

describe("Cloudflare's Email Sending domain when removing a domain", () => {
  const accountId = "a".repeat(32);
  const zoneId = "b".repeat(32);
  const credential = { accountId, apiToken: "cf-token-value-0123456789", tokenId: "c".repeat(32) };

  function cloudflare(options: {
    deleteTakes: boolean;
    listed?: boolean;
    /** Routing stays on: the delete only switches sending off. */
    onlyDisables?: boolean;
    /** The read after the delete is refused. */
    confirmDenied?: boolean;
  }) {
    const domains = options.listed === false ? [] : [{ tag: "d".repeat(32), name: "example.com", enabled: true }];
    const calls: Array<{ method: string; path: string }> = [];
    let deleted = false;
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace("/client/v4", "");
      const method = init?.method ?? "GET";
      calls.push({ method, path });
      if (method === "GET" && path === `/zones/${zoneId}/email/sending/subdomains`) {
        if (deleted && options.confirmDenied) return json({ success: false, errors: [{ code: 10000 }] }, 403);
        return json({ success: true, errors: [], result: domains });
      }
      if (method === "DELETE" && path === `/zones/${zoneId}/email/sending/subdomains/${"d".repeat(32)}`) {
        deleted = true;
        if (options.onlyDisables) domains[0]!.enabled = false;
        else if (options.deleteTakes) domains.splice(0, 1);
        return json({ success: true, errors: [], result: null });
      }
      return json({ success: false, errors: [{ code: 7003 }] }, 404);
    }) as typeof fetch;
    const setup = new CloudflareDomainSetup(new CloudflareApi(credential, fetchImpl), () => ({}) as S3Client);
    return { calls, domains, setup };
  }

  it("deletes it and checks it is gone", async () => {
    const { calls, domains, setup } = cloudflare({ deleteTakes: true });
    await setup.deleteProviderDomain(`${zoneId}:example.com`);
    expect(domains).toEqual([]);
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(2);
  });

  it("stays unfinished when it is still there after the delete", async () => {
    const { setup } = cloudflare({ deleteTakes: false });
    await expect(setup.deleteProviderDomain(`${zoneId}:example.com`)).rejects.toMatchObject({
      code: "CLOUDFLARE_SENDING_DOMAIN_STILL_PRESENT",
      retryable: true,
    });
  });

  it("stays unfinished when the check after the delete can't be read", async () => {
    const { setup } = cloudflare({ deleteTakes: false, confirmDenied: true });
    await expect(setup.deleteProviderDomain(`${zoneId}:example.com`)).rejects.toMatchObject({
      code: "CLOUDFLARE_SENDING_UNAVAILABLE",
    });
  });

  it("counts a sending domain Cloudflare keeps with sending off (routing still on) as done", async () => {
    const { domains, setup } = cloudflare({ deleteTakes: false, onlyDisables: true });
    await setup.deleteProviderDomain(`${zoneId}:example.com`);
    expect(domains).toEqual([expect.objectContaining({ name: "example.com", enabled: false })]);
  });

  it("does nothing when there is none", async () => {
    const { calls, setup } = cloudflare({ deleteTakes: true, listed: false });
    await setup.deleteProviderDomain(`${zoneId}:example.com`);
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
  });
});

describe("Resend's own domain when removing a domain", () => {
  function resendWith(error: { name: string; statusCode: number | null } | null) {
    const answer = async () => ({ data: error ? null : { id: "x" }, error });
    return { domains: { remove: vi.fn(answer) } } as unknown as Resend;
  }

  it("deletes it, and a missing one counts as deleted", async () => {
    const resend = resendWith(null);
    await new ResendDomainProvider(resend).deleteProviderDomain("rd-1");
    expect(resend.domains.remove).toHaveBeenCalledWith("rd-1");
    await expect(
      new ResendDomainProvider(resendWith({ name: "not_found", statusCode: 404 })).deleteProviderDomain("rd-1"),
    ).resolves.toBeUndefined();
  });

  it("reports any other failure, so the removal stays unfinished", async () => {
    await expect(
      new ResendDomainProvider(resendWith({ name: "application_error", statusCode: 500 })).deleteProviderDomain("rd-1"),
    ).rejects.toMatchObject({ retryable: true });
  });
});

describe("the SES key the docs describe can remove a domain", () => {
  it("lists a permission for every call SES teardown makes", async () => {
    const { readFileSync } = await import("node:fs");
    const page = readFileSync("docs/domains-and-providers.md", "utf8");
    const section = page.slice(page.indexOf("## Amazon SES"), page.indexOf("For each domain Batmail makes"));
    const granted = [...section.matchAll(/`([a-z0-9]+):([A-Za-z*]+)`/g)].map(([, service, action]) => ({
      service,
      pattern: new RegExp(`^${action!.replace(/\*/g, ".*")}$`),
    }));
    const allowed = (service: string, action: string) =>
      granted.some((grant) => grant.service === service && grant.pattern.test(action));

    const aws = fakeAws();
    const setup = new SesDomainSetup(aws.clients, sesCredential, async () => []);
    await setup.createDomain("example.org", { receivingEnabled: true, sendingEnabled: true });
    await setup.configureWebhook({ providerDomainId: "example.org" });
    aws.world.objects.set(sesDropBoxBucket(sesCredential), new Set([`${sesDropBoxPrefix("example.org")}one.eml`]));
    const before = aws.calls.length;
    await setup.removeOwnResources("example.org");
    await setup.deleteProviderDomain("example.org");
    const service: Record<string, string> = {
      DeleteReceiptRule: "ses",
      ListReceiptRuleSets: "ses",
      DescribeReceiptRuleSet: "ses",
      DeleteConfigurationSet: "ses",
      DeleteEmailIdentity: "ses",
      DeleteTopic: "sns",
      DeleteQueue: "sqs",
      DeleteObject: "s3",
    };
    // S3 names listing a bucket ListBucket, not ListObjectsV2.
    const action = (name: string) => (name === "ListObjectsV2" ? "ListBucket" : name);
    const used = aws.calls.slice(before).map((call) => call.name);
    expect(used).toContain("DeleteTopic");
    for (const name of used) {
      expect(service[name] ?? (name === "ListObjectsV2" ? "s3" : undefined), name).toBeDefined();
      expect(allowed(service[name] ?? "s3", action(name)), name).toBe(true);
    }
  });
});

describe("SES teardown finds its rule in any rule set", () => {
  it("deletes its rule from a set that is no longer active, leaving the other set's rules", async () => {
    const aws = fakeAws();
    const setup = new SesDomainSetup(aws.clients, sesCredential, async () => []);
    await setup.createDomain("example.org", { receivingEnabled: true, sendingEnabled: true });
    const name = sesResourceName("example.org");
    // The account switched to another active set after setup, which holds
    // someone's rule that happens to have the same name.
    aws.world.inactiveSets.set(aws.world.ruleSet!, aws.world.rules);
    aws.world.ruleSet = "their-new-set";
    const theirs = [
      { Name: "theirs", Enabled: true, Recipients: ["other.org"] },
      {
        Name: name,
        Enabled: true,
        Recipients: ["unrelated.example"],
        Actions: [{ S3Action: { BucketName: "their-bucket", ObjectKeyPrefix: "in/" } }],
      },
    ];
    aws.world.rules = structuredClone(theirs);
    await setup.removeOwnResources("example.org");
    for (const rules of aws.world.inactiveSets.values()) expect(rules.some((rule) => rule.Name === name)).toBe(false);
    expect(aws.world.rules).toEqual(theirs);
  });

  it("stays unfinished when the key can't list the rule sets", async () => {
    const aws = fakeAws();
    const setup = new SesDomainSetup(aws.clients, sesCredential, async () => []);
    await setup.createDomain("example.org", { receivingEnabled: true, sendingEnabled: true });
    const denied = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === "ListReceiptRuleSetsCommand") {
          throw Object.assign(new Error("AccessDenied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
        }
        return (aws.clients.ses as unknown as { send: (c: unknown) => Promise<unknown> }).send(command);
      },
    };
    const limited = new SesDomainSetup({ ...aws.clients, ses: denied } as never, sesCredential, async () => []);
    await expect(limited.removeOwnResources("example.org")).rejects.toMatchObject({
      code: "SES_RECEIVING_PERMISSION_DENIED",
    });
    expect(aws.world.configurationSets.has(sesResourceName("example.org"))).toBe(true);
  });
});
