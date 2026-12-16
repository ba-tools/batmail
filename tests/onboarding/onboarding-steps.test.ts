import { describe, expect, it } from "vitest";
import {
  newConnectionName,
  applyUpdate,
  choicesUsable,
  dnsCheckState,
  CLOUDFLARE_TOKEN_PERMISSIONS,
  connectedChoices,
  createKeyUrl,
  effectiveProgress,
  furthestStep,
  initialProgress,
  isDomainName,
  needsPublicAddress,
  nextStep,
  normalizeDomainName,
  ONBOARDING_STEPS,
  onboardingUpdateSchema,
  OnboardingRuleError,
  parseOnboardingView,
  previousStep,
  providerRoles,
  providersNeedingAddress,
  providersToConnect,
  readStep,
  recordProgress,
  recordWay,
  setupRequired,
  setupStage,
  showsFinishSetup,
  showsStepper,
  SUGGESTED_CHOICES,
  type OnboardingProgress,
} from "@/modules/onboarding/domain/onboarding";

const DOMAIN = "01984d40-67d0-7bd1-bb56-34c144237002";
const ADDRESS = "01984d40-67d0-7bd1-bb56-34c144237001";

function progress(overrides: Partial<OnboardingProgress> = {}): OnboardingProgress {
  return { ...initialProgress("domain"), ...overrides };
}

describe("the guided setup's state", () => {
  it("opens on a new install, and is done on one that has a mailbox already", () => {
    expect(initialProgress("domain")).toEqual({
      status: "open",
      step: "domain",
      completed: [],
      choices: { receiving: null, sending: null },
      domainId: null,
      addressId: null,
    });
    expect(initialProgress("address").status).toBe("later");
    expect(initialProgress("ready").status).toBe("done");
  });

  it("shows the stepper only while open, and Finish setup until done", () => {
    expect(showsStepper({ status: "open" })).toBe(true);
    expect(showsStepper({ status: "later" })).toBe(false);
    expect(showsStepper({ status: "done" })).toBe(false);
    expect(showsFinishSetup({ status: "open" })).toBe(true);
    expect(showsFinishSetup({ status: "later" })).toBe(true);
    expect(showsFinishSetup({ status: "done" })).toBe(false);
  });

  it("runs the three steps in order, and ends with the mailbox", () => {
    expect(ONBOARDING_STEPS).toEqual(["domain", "connect", "address"]);
    expect(nextStep("domain")).toBe("connect");
    expect(nextStep("connect")).toBe("address");
    expect(nextStep("address")).toBeNull();
    expect(previousStep("domain")).toBeNull();
    expect(previousStep("address")).toBe("connect");
    // A setup stored when DNS had its own step goes on where the records are now.
    expect(readStep("dns")).toBe("connect");
    expect(readStep("address")).toBe("address");
    expect(readStep("test")).toBeNull();
    expect(readStep("billing")).toBeNull();
  });

  it("keeps done steps once each, in step order", () => {
    let state = progress();
    state = applyUpdate(state, { complete: "connect", step: "address" });
    state = applyUpdate(state, { complete: "domain" });
    state = applyUpdate(state, { complete: "connect" });
    expect(state.completed).toEqual(["domain", "connect"]);
    expect(state.step).toBe("address");
  });

  it("finishes later and comes back to the same step", () => {
    const later = applyUpdate(progress({ step: "domain" }), { status: "later" });
    expect(later).toMatchObject({ status: "later", step: "domain" });
    expect(applyUpdate(later, { status: "open" })).toMatchObject({ status: "open", step: "domain" });
  });

  it("refuses choosing nothing both ways", () => {
    expect(() => applyUpdate(progress(), { choices: { receiving: "none", sending: "none" } })).toThrow(OnboardingRuleError);
    expect(applyUpdate(progress(), { choices: { receiving: "ses", sending: "none" } }).choices).toEqual({
      receiving: "ses",
      sending: "none",
    });
  });

  it("restarts at a step for another domain, forgetting the last domain and address", () => {
    const finished = progress({
      status: "done",
      step: "address",
      completed: [...ONBOARDING_STEPS],
      domainId: DOMAIN,
      addressId: ADDRESS,
    });
    expect(applyUpdate(finished, { restartAt: "connect" })).toEqual({
      ...finished,
      status: "open",
      step: "connect",
      completed: ["domain"],
      domainId: null,
      addressId: null,
    });
  });

  it("does not change the state it was given", () => {
    const state = progress();
    applyUpdate(state, { complete: "domain", step: "connect", domainId: DOMAIN });
    expect(state).toEqual(progress());
  });
});

describe("where an unfinished install picks the setup up", () => {
  const OTHER = "01984d40-67d0-7bd1-bb56-34c144237003";
  const bare = { id: DOMAIN, hasProvider: false, hasAddress: false };
  const served = { id: OTHER, hasProvider: true, hasAddress: false };

  it("works out what the install lacks from its domains and addresses", () => {
    expect(setupStage([], null)).toEqual({ stage: "domain", domainId: null, pickedLive: false });
    expect(setupStage([bare], null)).toEqual({ stage: "providers", domainId: DOMAIN, pickedLive: false });
    expect(setupStage([bare, served], null)).toEqual({ stage: "address", domainId: OTHER, pickedLive: false });
    expect(setupStage([bare, { ...served, hasAddress: true }], DOMAIN)).toEqual({
      stage: "ready",
      domainId: DOMAIN,
      pickedLive: true,
    });
    // An address on a domain with no provider doesn't make mail flow.
    expect(setupStage([{ ...bare, hasAddress: true }], null).stage).toBe("providers");
  });

  it("prefers the domain this run picked when it fits the stage", () => {
    const second = { ...bare, id: OTHER };
    expect(setupStage([bare, second], OTHER).domainId).toBe(OTHER);
    // Resuming at the address step needs a domain with a provider.
    expect(setupStage([bare, served], DOMAIN)).toMatchObject({ stage: "address", domainId: OTHER, pickedLive: true });
  });

  it("opens the setup at the missing step, even after Finish later", () => {
    const later = progress({ status: "later", step: "address" });
    expect(effectiveProgress(later, setupStage([], null))).toMatchObject({ status: "open", step: "domain", domainId: null });
    expect(effectiveProgress(later, setupStage([bare], null))).toMatchObject({
      status: "open",
      step: "domain",
      domainId: DOMAIN,
    });
    expect(effectiveProgress(later, setupStage([served], null))).toMatchObject({
      status: "open",
      step: "address",
      domainId: OTHER,
    });
  });

  it("keeps an open setup on its step while the install allows it", () => {
    const connecting = progress({ step: "connect", domainId: DOMAIN });
    expect(effectiveProgress(connecting, setupStage([bare], DOMAIN))).toEqual(connecting);
    // A step the install can't reach yet goes back to the missing one.
    expect(effectiveProgress(progress({ step: "address" }), setupStage([bare], null))).toMatchObject({
      step: "domain",
      domainId: DOMAIN,
    });
    // Adding another domain: the first step with none picked stays empty.
    expect(effectiveProgress(progress({ step: "domain" }), setupStage([served], null)).domainId).toBeNull();
  });

  it("shows no step done past what the install has", () => {
    const old = progress({ status: "later", step: "address", completed: ["domain", "connect", "address"] });
    expect(effectiveProgress(old, setupStage([], null)).completed).toEqual(["domain"]);
    expect(effectiveProgress(old, setupStage([bare], null)).completed).toEqual(["domain", "connect"]);
  });

  it("leaves a ready install, or one the owner finished, as stored", () => {
    const ready = setupStage([{ ...served, hasAddress: true }], null);
    const later = progress({ status: "later", step: "address" });
    expect(effectiveProgress(later, ready)).toEqual(later);
    const done = progress({ status: "done", step: "address" });
    expect(effectiveProgress(done, setupStage([], null))).toEqual(done);
  });

  it("reaches steps only as far as the install allows, and can't be set aside until ready", () => {
    expect(furthestStep("domain")).toBe("domain");
    expect(furthestStep("providers")).toBe("connect");
    expect(furthestStep("address")).toBe("address");
    expect(furthestStep("ready")).toBe("address");
    expect(setupRequired({ facts: { stage: "address" } })).toBe(true);
    expect(setupRequired({ facts: { stage: "ready" } })).toBe(false);
  });
});

describe("what the browser may send", () => {
  it("accepts one change or several, and nothing else", () => {
    expect(onboardingUpdateSchema.safeParse({ step: "domain" }).success).toBe(true);
    expect(onboardingUpdateSchema.safeParse({ status: "later" }).success).toBe(true);
    expect(onboardingUpdateSchema.safeParse({ domainId: DOMAIN, complete: "domain", step: "address" }).success).toBe(true);
    expect(onboardingUpdateSchema.safeParse({ domainId: null }).success).toBe(true);
    expect(onboardingUpdateSchema.safeParse({}).success).toBe(false);
    expect(onboardingUpdateSchema.safeParse({ step: "billing" }).success).toBe(false);
    expect(onboardingUpdateSchema.safeParse({ status: "finished" }).success).toBe(false);
    expect(onboardingUpdateSchema.safeParse({ domainId: "not-an-id" }).success).toBe(false);
    expect(onboardingUpdateSchema.safeParse({ step: "domain", owner: "someone" }).success).toBe(false);
    expect(onboardingUpdateSchema.safeParse({ choices: { receiving: "gmail", sending: "ses" } }).success).toBe(false);
  });

  it("reads only a well-formed view; anything else shows nothing", () => {
    const view = { ...progress(), facts: { activeDomains: 0, publicAddress: false, stage: "domain" as const } };
    expect(parseOnboardingView(view)).toEqual(view);
    expect(parseOnboardingView([])).toBeNull();
    expect(parseOnboardingView(undefined)).toBeNull();
    expect(parseOnboardingView({ ...view, status: "maybe" })).toBeNull();
    expect(parseOnboardingView({ ...view, facts: undefined })).toBeNull();
    expect(parseOnboardingView({ ...view, facts: { ...view.facts, stage: "billing" } })).toBeNull();
    expect(parseOnboardingView({ ...view, step: "welcome" })).toBeNull();
  });
});

describe("naming the domain", () => {
  it("takes a domain or a subdomain, however it is typed", () => {
    for (const name of ["example.com", "mail.example.com", "a.b.example.co.uk", " Example.COM. ", "my-mail.example", "xn--bcher-kva.example", "example.xn--p1ai"]) {
      expect(isDomainName(name), name).toBe(true);
    }
    expect(normalizeDomainName(" Example.COM. ")).toBe("example.com");
  });

  it("refuses anything else", () => {
    const long = "a".repeat(64);
    for (const name of [
      "", "example", "example.", ".example.com", "example..com", "-a.example.com", "a-.example.com", "my mail.example.com",
      "my_mail.example.com", "https://example.com", "example.com/mail", "example.com:25", "you@example.com", "192.0.2.1",
      "example.c", `${long}.example.com`, `${"abc.".repeat(64)}com`,
    ]) {
      expect(isDomainName(name), name).toBe(false);
    }
  });
});

describe("choosing providers", () => {
  it("needs a public address only for webhook notices", () => {
    expect(needsPublicAddress("resend", "receiving")).toBe(false);
    expect(needsPublicAddress("resend", "sending")).toBe(false);
    expect(needsPublicAddress("cloudflare", "receiving")).toBe(true);
    expect(needsPublicAddress("cloudflare", "sending")).toBe(false);
    expect(needsPublicAddress("ses", "receiving")).toBe(false);
    expect(needsPublicAddress("ses", "sending")).toBe(false);
  });

  it("suggests one provider for both ways that works on any install, and takes any complete choice", () => {
    expect(SUGGESTED_CHOICES).toEqual({ receiving: "resend", sending: "resend" });
    expect(providersNeedingAddress(SUGGESTED_CHOICES, false)).toEqual([]);
    expect(choicesUsable(SUGGESTED_CHOICES)).toBe(true);
    expect(choicesUsable({ receiving: null, sending: "ses" })).toBe(false);
    expect(choicesUsable({ receiving: "none", sending: "none" })).toBe(false);
    expect(choicesUsable({ receiving: "none", sending: "cloudflare" })).toBe(true);
  });

  it("names the chosen providers still waiting for a public address", () => {
    expect(providersNeedingAddress({ receiving: "cloudflare", sending: "resend" }, false)).toEqual(["cloudflare"]);
    expect(providersNeedingAddress({ receiving: "resend", sending: "resend" }, false)).toEqual([]);
    expect(providersNeedingAddress({ receiving: "ses", sending: "cloudflare" }, false)).toEqual([]);
    expect(providersNeedingAddress({ receiving: "cloudflare", sending: "resend" }, true)).toEqual([]);
  });

  it("says what each chosen provider does for the domain", () => {
    expect(providerRoles({ receiving: "cloudflare", sending: "resend" })).toEqual([
      { provider: "cloudflare", ways: ["receiving"] },
      { provider: "resend", ways: ["sending"] },
    ]);
    expect(providerRoles({ receiving: "ses", sending: "ses" })).toEqual([
      { provider: "ses", ways: ["receiving", "sending"] },
    ]);
  });

  it("starts a new domain on the providers already connected, defaults first", () => {
    const ses = { provider: "ses", isDefault: false, capabilities: ["receiving", "sending", "domain_setup"] };
    const resend = { provider: "resend", isDefault: true, capabilities: ["receiving", "sending", "domain_setup"] };
    const cloudflare = { provider: "cloudflare", isDefault: true, capabilities: ["receiving", "domain_setup"] };
    expect(connectedChoices([])).toBeNull();
    expect(connectedChoices([ses])).toEqual({ receiving: "ses", sending: "ses" });
    expect(connectedChoices([ses, resend])).toEqual({ receiving: "resend", sending: "resend" });
    expect(connectedChoices([cloudflare])).toEqual({ receiving: "cloudflare", sending: "none" });
  });

  it("asks to connect each chosen provider once", () => {
    expect(providersToConnect({ receiving: "cloudflare", sending: "resend" })).toEqual(["cloudflare", "resend"]);
    expect(providersToConnect({ receiving: "ses", sending: "ses" })).toEqual(["ses"]);
    expect(providersToConnect({ receiving: "none", sending: "resend" })).toEqual(["resend"]);
    expect(providersToConnect({ receiving: null, sending: null })).toEqual([]);
  });
});

describe("a domain's DNS records", () => {
  it("shows how far each record is", () => {
    const at = (status: string, lookupStatus: string | null, started = true) => recordProgress({ status, lookupStatus }, started);
    expect(at("NOT_STARTED", null, false)).toBe("pending");
    expect(at("FAILED", "MISSING", false)).toBe("pending");
    expect(at("NOT_STARTED", null)).toBe("verifying");
    expect(at("NOT_STARTED", "MISSING")).toBe("notFound");
    expect(at("PENDING", "WRONG")).toBe("wrong");
    expect(at("PENDING", "FOUND")).toBe("found");
    expect(at("VERIFIED", "MISSING")).toBe("verified");
  });

  it("says whether the records are still being looked up", () => {
    const time = "2026-08-10T12:00:00.000Z";
    expect(dnsCheckState({})).toBe("notStarted");
    expect(dnsCheckState({ dnsCheck: { startedAt: null, nextAt: null } })).toBe("notStarted");
    expect(dnsCheckState({ dnsCheck: { startedAt: time, nextAt: time } })).toBe("running");
    expect(dnsCheckState({ dnsCheck: { startedAt: time, nextAt: null } })).toBe("stopped");
  });

  it("sorts records into receiving and sending, with the bounce record under sending", () => {
    expect(recordWay({ providerRecord: "DKIM", type: "TXT" })).toBe("sending");
    expect(recordWay({ providerRecord: "SPF", type: "TXT" })).toBe("sending");
    expect(recordWay({ providerRecord: "SPF", type: "MX" })).toBe("sending");
    expect(recordWay({ providerRecord: "Receiving", type: "MX" })).toBe("receiving");
  });
});

describe("making a key", () => {
  it("saves the key under the name given, or the provider's for its first key", () => {
    expect(newConnectionName(" Work account ", "Resend", ["Resend"], false)).toEqual({ name: "Work account" });
    expect(newConnectionName("", "Resend", ["My Cloudflare"], true)).toEqual({ name: "Resend" });
    expect(newConnectionName("", "Resend", ["My Resend"], false)).toEqual({ problem: "required" });
    expect(newConnectionName(" ", "Resend", ["resend "], true)).toEqual({ problem: "required" });
    expect(newConnectionName("work Account", "Resend", ["Work account"], false)).toEqual({ problem: "taken" });
  });

  it("opens Cloudflare with the token's permissions filled in", () => {
    const url = new URL(createKeyUrl("cloudflare"));
    expect(url.origin).toBe("https://dash.cloudflare.com");
    expect(url.pathname).toBe("/profile/api-tokens");
    expect(JSON.parse(url.searchParams.get("permissionGroupKeys")!)).toEqual(CLOUDFLARE_TOKEN_PERMISSIONS);
    expect(CLOUDFLARE_TOKEN_PERMISSIONS).toContainEqual({ key: "dns", type: "edit" });
    expect(CLOUDFLARE_TOKEN_PERMISSIONS).toContainEqual({ key: "zone", type: "read" });
    expect(url.searchParams.get("name")).toBe("Batmail");
  });

  it("opens Resend's API keys page and the AWS IAM console", () => {
    expect(createKeyUrl("resend")).toBe("https://resend.com/api-keys");
    expect(new URL(createKeyUrl("ses")).hostname).toBe("console.aws.amazon.com");
  });
});
