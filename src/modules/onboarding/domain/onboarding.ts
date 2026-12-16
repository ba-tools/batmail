import { z } from "zod";

/**
 * The guided first run: a stepper in the app shell. It starts from the
 * domain and who carries its mail, then those providers' keys and DNS
 * records, and its first mailbox, which finishes it. Until the install has a
 * domain with a provider and an address, signing in opens it at the step the
 * install is missing. Pure rules, shared by the server and the browser.
 */

export const ONBOARDING_STEPS = ["domain", "connect", "address"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/**
 * open: the stepper shows on the mailbox page.
 * later: the owner chose "Finish later"; a sidebar entry brings it back.
 * done: the first mailbox is made; nothing is shown on the mailbox page.
 */
export const ONBOARDING_STATUSES = ["open", "later", "done"] as const;
export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number];

/**
 * What the install still lacks before mail can flow, read from its domains
 * and addresses:
 * domain: no domain yet;
 * providers: a domain, but no provider on any domain;
 * address: a domain with a provider, but no address on one;
 * ready: a domain with a provider and an address. DNS may still be pending:
 * the worker keeps checking it, and the Domains screen shows it.
 */
export const SETUP_STAGES = ["domain", "providers", "address", "ready"] as const;
export type SetupStage = (typeof SETUP_STAGES)[number];

/** In the order the first step lists them. */
export const SETUP_PROVIDERS = ["resend", "ses", "cloudflare"] as const;
export type SetupProvider = (typeof SETUP_PROVIDERS)[number];
export type DirectionChoice = SetupProvider | "none";
export type Direction = "receiving" | "sending";

export type OnboardingChoices = {
  receiving: DirectionChoice | null;
  sending: DirectionChoice | null;
};

/** What is stored: one row per install. */
export type OnboardingProgress = {
  status: OnboardingStatus;
  step: OnboardingStep;
  completed: OnboardingStep[];
  choices: OnboardingChoices;
  /** The domain and address this run set up, so a reopened run can add another. */
  domainId: string | null;
  addressId: string | null;
};

/** What the install already has, read fresh on every request. */
export type OnboardingFacts = {
  activeDomains: number;
  /** WEBHOOK_BASE_URL is set: providers can reach the install. */
  publicAddress: boolean;
  stage: SetupStage;
};

export type OnboardingView = OnboardingProgress & { facts: OnboardingFacts };

/** One live domain, as the stage is worked out from it. */
export type SetupDomain = {
  id: string;
  /** It receives or sends through a provider. */
  hasProvider: boolean;
  /** A live address is on it. */
  hasAddress: boolean;
};

export type SetupState = {
  stage: SetupStage;
  /** The domain a resumed setup works on: the oldest that fits the stage. */
  domainId: string | null;
  /** The domain this run picked is still live. */
  pickedLive: boolean;
};

/**
 * Where the install stands. `domains` are the live ones, oldest first; the
 * domain this run picked is preferred whenever it fits the stage.
 */
export function setupStage(domains: readonly SetupDomain[], pickedDomainId: string | null): SetupState {
  const picked = domains.find((domain) => domain.id === pickedDomainId) ?? null;
  const pickedLive = picked !== null;
  if (domains.length === 0) return { stage: "domain", domainId: null, pickedLive };
  const served = domains.filter((domain) => domain.hasProvider);
  if (served.some((domain) => domain.hasAddress)) return { stage: "ready", domainId: picked?.id ?? null, pickedLive };
  if (served.length > 0) {
    return { stage: "address", domainId: (picked?.hasProvider ? picked : served[0]).id, pickedLive };
  }
  return { stage: "providers", domainId: (picked ?? domains[0]).id, pickedLive };
}

/** The furthest step each stage lets the setup reach. */
const STAGE_LIMIT: Record<SetupStage, OnboardingStep> = {
  domain: "domain",
  providers: "connect",
  address: "address",
  ready: "address",
};

/** Where an unfinished install picks the setup up. */
const STAGE_RESUME: Record<Exclude<SetupStage, "ready">, OnboardingStep> = {
  domain: "domain",
  providers: "domain",
  address: "address",
};

/** The furthest step the setup may show at this stage. */
export function furthestStep(stage: SetupStage): OnboardingStep {
  return STAGE_LIMIT[stage];
}

/**
 * The progress as shown. While the install lacks a domain, a provider or an
 * address, the setup is open whatever was stored (unless the owner finished
 * it). It stays on the stored step and domain when that step can be reached
 * yet; otherwise it opens on the step the install is missing, for the
 * domain that needs it.
 */
export function effectiveProgress(stored: OnboardingProgress, setup: SetupState): OnboardingProgress {
  if (setup.stage === "ready" || stored.status === "done") return stored;
  const limit = stepIndex(STAGE_LIMIT[setup.stage]);
  // A step past what the install has can't be done yet (the domain it was
  // done for may have gone).
  const progress = { ...stored, completed: stored.completed.filter((step) => stepIndex(step) <= limit) };
  const reachable = progress.status === "open" && stepIndex(progress.step) <= limit;
  if (!reachable) {
    return { ...progress, status: "open", step: STAGE_RESUME[setup.stage], domainId: setup.domainId };
  }
  // On the first step with no domain picked, the owner is adding one.
  const domainId = setup.pickedLive
    ? progress.domainId
    : progress.step === "domain"
      ? null
      : setup.domainId;
  return { ...progress, domainId };
}

/** Whether the owner must finish the setup before the mailbox is any use. */
export function setupRequired(view: { facts: Pick<OnboardingFacts, "stage"> }) {
  return view.facts.stage !== "ready";
}

/** A stored step. DNS had a step of its own once; it is part of Connect now. */
export function readStep(value: string): OnboardingStep | null {
  if (value === "dns") return "connect";
  return isOnboardingStep(value) ? value : null;
}

export function isOnboardingStep(value: unknown): value is OnboardingStep {
  return typeof value === "string" && (ONBOARDING_STEPS as readonly string[]).includes(value);
}

export function stepIndex(step: OnboardingStep) {
  return ONBOARDING_STEPS.indexOf(step);
}

export function nextStep(step: OnboardingStep): OnboardingStep | null {
  return ONBOARDING_STEPS[stepIndex(step) + 1] ?? null;
}

export function previousStep(step: OnboardingStep): OnboardingStep | null {
  const index = stepIndex(step);
  return index > 0 ? ONBOARDING_STEPS[index - 1] : null;
}

/** A fresh run: nothing chosen, on the first step. */
export function initialProgress(stage: SetupStage): OnboardingProgress {
  return {
    // A new install opens on the stepper; one that has a mailbox already
    // needs no setup. In between, it opens at what the install lacks.
    status: stage === "ready" ? "done" : stage === "domain" ? "open" : "later",
    step: "domain",
    completed: [],
    choices: { receiving: null, sending: null },
    domainId: null,
    addressId: null,
  };
}

/** Whether the stepper takes the place of the mailbox. */
export function showsStepper(view: Pick<OnboardingView, "status">) {
  return view.status === "open";
}

/** Whether the sidebar shows "Finish setup". */
export function showsFinishSetup(view: Pick<OnboardingView, "status">) {
  return view.status !== "done";
}

const uuid = z.string().uuid();
const direction = z.enum(["cloudflare", "resend", "ses", "none"]);

/** A change the browser asks for. Every field is optional; at least one is given. */
export const onboardingUpdateSchema = z
  .object({
    status: z.enum(ONBOARDING_STATUSES).optional(),
    step: z.enum(ONBOARDING_STEPS).optional(),
    /** Marks a step done (it stays done). */
    complete: z.enum(ONBOARDING_STEPS).optional(),
    choices: z
      .object({ receiving: direction.nullable(), sending: direction.nullable() })
      .strict()
      .optional(),
    domainId: uuid.nullable().optional(),
    addressId: uuid.nullable().optional(),
    /** Starts again from a step, forgetting the domain and address picked before. */
    restartAt: z.enum(ONBOARDING_STEPS).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: "Nothing to change" });
export type OnboardingUpdate = z.infer<typeof onboardingUpdateSchema>;

export class OnboardingRuleError extends Error {
  constructor(readonly code: "NOTHING_CHOSEN") {
    super(code);
    this.name = "OnboardingRuleError";
  }
}

/** The progress after `update`, in step order and without repeats. */
export function applyUpdate(current: OnboardingProgress, update: OnboardingUpdate): OnboardingProgress {
  let next: OnboardingProgress = {
    ...current,
    completed: [...current.completed],
    choices: { ...current.choices },
  };
  if (update.restartAt) {
    next = {
      ...next,
      status: "open",
      step: update.restartAt,
      // Steps before the restart point stay done; the rest are done again.
      completed: next.completed.filter((step) => stepIndex(step) < stepIndex(update.restartAt!)),
      domainId: null,
      addressId: null,
    };
  }
  if (update.choices) {
    if (update.choices.receiving === "none" && update.choices.sending === "none") {
      throw new OnboardingRuleError("NOTHING_CHOSEN");
    }
    next.choices = { receiving: update.choices.receiving, sending: update.choices.sending };
  }
  if (update.domainId !== undefined) next.domainId = update.domainId;
  if (update.addressId !== undefined) next.addressId = update.addressId;
  if (update.complete && !next.completed.includes(update.complete)) {
    next.completed = [...next.completed, update.complete];
  }
  next.completed = ONBOARDING_STEPS.filter((step) => next.completed.includes(step));
  if (update.step) next.step = update.step;
  if (update.status) next.status = update.status;
  return next;
}

/**
 * Which choices need a public address: the Cloudflare relay's notices reach
 * the install through a webhook. Resend's mail is fetched with its key, SES
 * is read from a queue, and Cloudflare sends through its API.
 */
export function needsPublicAddress(provider: SetupProvider, way: Direction) {
  return provider === "cloudflare" && way === "receiving";
}

/** The first choice: one key for both ways, with or without a public address. */
export const SUGGESTED_CHOICES: OnboardingChoices = { receiving: "resend", sending: "resend" };

/**
 * The name a key added in the setup is saved under: the one given, or the
 * provider's own for its first key. Otherwise what is wrong.
 */
export function newConnectionName(
  given: string,
  provider: string,
  taken: readonly string[],
  first: boolean,
): { name: string } | { problem: "required" | "taken" } {
  const used = new Set(taken.map((name) => name.trim().toLowerCase()));
  const name = given.trim();
  if (name) return used.has(name.toLowerCase()) ? { problem: "taken" } : { name };
  return !first || used.has(provider.toLowerCase()) ? { problem: "required" } : { name: provider };
}

/**
 * Where one DNS record stands: not looked for yet, being looked for, not
 * there, there with another value, found in DNS, or confirmed by the
 * provider. `started` is whether the owner said the records are added.
 */
export type RecordProgress = "pending" | "verifying" | "notFound" | "wrong" | "found" | "verified";

export function recordProgress(
  record: { status: string; lookupStatus?: string | null },
  started: boolean,
): RecordProgress {
  if (record.status === "VERIFIED") return "verified";
  if (!started) return "pending";
  if (record.lookupStatus === "FOUND") return "found";
  if (record.lookupStatus === "WRONG") return "wrong";
  return record.lookupStatus === "MISSING" ? "notFound" : "verifying";
}

/** The look at a domain's DNS records: not started, going on, or over (three days without success). */
export function dnsCheckState(domain: {
  dnsCheck?: { startedAt: string | null; nextAt: string | null };
}): "notStarted" | "running" | "stopped" {
  if (!domain.dnsCheck?.startedAt) return "notStarted";
  return domain.dnsCheck.nextAt ? "running" : "stopped";
}

/** What a DNS record is for: receiving mail, or sending it (its bounces included). */
export function recordWay(record: { providerRecord: string; type: string }): Direction {
  const label = record.providerRecord.toUpperCase();
  return record.type === "MX" && !label.includes("SPF") ? "receiving" : "sending";
}

/**
 * The providers already connected, as a first choice for a new domain:
 * each direction takes the default connection that can serve it, any
 * other connection otherwise. Null when nothing connected can serve
 * either direction.
 */
export function connectedChoices(
  connections: ReadonlyArray<{ provider: string; isDefault: boolean; capabilities: readonly string[] }>,
): OnboardingChoices | null {
  const ordered = [...connections].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  const pick = (way: Direction): DirectionChoice => {
    const found = ordered.find(
      (connection) =>
        (SETUP_PROVIDERS as readonly string[]).includes(connection.provider) && connection.capabilities.includes(way),
    );
    return found ? (found.provider as SetupProvider) : "none";
  };
  const choices = { receiving: pick("receiving"), sending: pick("sending") };
  return choices.receiving === "none" && choices.sending === "none" ? null : choices;
}

/** Whether the choices are complete: both directions answered, one at least served. */
export function choicesUsable(choices: OnboardingChoices) {
  return (
    choices.receiving !== null &&
    choices.sending !== null &&
    !(choices.receiving === "none" && choices.sending === "none")
  );
}

/** The chosen providers that need a public address this install lacks. */
export function providersNeedingAddress(choices: OnboardingChoices, publicAddress: boolean): SetupProvider[] {
  if (publicAddress) return [];
  const wanted = (["receiving", "sending"] as const).flatMap((way) => {
    const choice = choices[way];
    return choice && choice !== "none" && needsPublicAddress(choice, way) ? [choice] : [];
  });
  return [...new Set(wanted)];
}

/** What each chosen provider does for the domain, receiving first. */
export function providerRoles(choices: OnboardingChoices): Array<{ provider: SetupProvider; ways: Direction[] }> {
  return providersToConnect(choices).map((provider) => ({
    provider,
    ways: (["receiving", "sending"] as const).filter((way) => choices[way] === provider),
  }));
}

/** The providers the Connect step asks for, once each, receiving first. */
export function providersToConnect(choices: OnboardingChoices): SetupProvider[] {
  const wanted = [choices.receiving, choices.sending].filter(
    (choice): choice is SetupProvider => choice !== null && choice !== "none",
  );
  return [...new Set(wanted)];
}

/**
 * Cloudflare's dashboard opens a new API token with these permissions
 * filled in: the list in docs/domains-and-providers.md, without Email Sending.
 * The owner still chooses the account and zones, and adds Email Sending to send.
 */
export const CLOUDFLARE_TOKEN_PERMISSIONS = [
  { key: "zone", type: "read" },
  { key: "dns", type: "edit" },
  { key: "email_routing_rules", type: "edit" },
  // Turning Email Routing on for a zone is a zone setting.
  { key: "zone_settings", type: "edit" },
  { key: "workers_scripts", type: "edit" },
  { key: "workers_r2", type: "edit" },
] as const;

/** Cloudflare's page for a new token, filled in: every domain, unless the owner narrows it there. */
function cloudflareTokenUrl(name: string, permissions: ReadonlyArray<{ key: string; type: string }>) {
  const params = new URLSearchParams({
    permissionGroupKeys: JSON.stringify(permissions),
    name,
    accountId: "*",
    zoneId: "all",
  });
  return `https://dash.cloudflare.com/profile/api-tokens?${params}`;
}

/** A token that only finds the owner's domains and changes their DNS records. */
export const CREATE_DNS_TOKEN_URL = cloudflareTokenUrl("Batmail DNS", [
  { key: "zone", type: "read" },
  { key: "dns", type: "edit" },
]);

/** Where each provider's console makes a key with the right permissions. */
export function createKeyUrl(provider: SetupProvider): string {
  if (provider === "cloudflare") return cloudflareTokenUrl("Batmail", CLOUDFLARE_TOKEN_PERMISSIONS);
  if (provider === "resend") return "https://resend.com/api-keys";
  return "https://console.aws.amazon.com/iam/home#/users";
}

/** A typed domain as it is saved: lowercase, without spaces around it or a final dot. */
export function normalizeDomainName(value: string) {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * Whether a name can be a mail domain: a domain or subdomain such as
 * example.com or mail.example.com. No address, port, path or IP address.
 */
export function isDomainName(value: string) {
  const name = normalizeDomainName(value);
  const labels = name.split(".");
  if (name.length > 253 || labels.length < 2) return false;
  if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
  return /^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(labels[labels.length - 1]);
}

/** Reads a view the server sent; anything malformed is null (show nothing). */
export function parseOnboardingView(value: unknown): OnboardingView | null {
  const schema = z.object({
    status: z.enum(ONBOARDING_STATUSES),
    step: z.enum(ONBOARDING_STEPS),
    completed: z.array(z.enum(ONBOARDING_STEPS)),
    choices: z.object({ receiving: direction.nullable(), sending: direction.nullable() }),
    domainId: uuid.nullable(),
    addressId: uuid.nullable(),
    facts: z.object({
      activeDomains: z.number().int().min(0),
      publicAddress: z.boolean(),
      stage: z.enum(SETUP_STAGES),
    }),
  });
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
