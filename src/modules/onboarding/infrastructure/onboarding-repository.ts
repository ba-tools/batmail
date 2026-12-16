import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/platform/db/prisma";
import type { RequestContext } from "@/platform/context";
import { appendAuditEvent } from "@/platform/audit";
import { publish } from "@/platform/live-updates";
import {
  applyUpdate,
  effectiveProgress,
  initialProgress,
  isOnboardingStep,
  ONBOARDING_STATUSES,
  readStep,
  type DirectionChoice,
  type OnboardingProgress,
  type OnboardingStatus,
  type OnboardingUpdate,
  type OnboardingView,
  setupStage,
  type SetupDomain,
} from "../domain/onboarding";

export class OnboardingError extends Error {
  constructor(readonly code: "DOMAIN_NOT_FOUND" | "ADDRESS_NOT_FOUND") {
    super(code);
    this.name = "OnboardingError";
  }
}

type Row = {
  status: string;
  currentStep: string;
  completedSteps: string[];
  receivingProvider: string | null;
  sendingProvider: string | null;
  domainId: string | null;
  addressId: string | null;
};

const ROW = {
  status: true,
  currentStep: true,
  completedSteps: true,
  receivingProvider: true,
  sendingProvider: true,
  domainId: true,
  addressId: true,
} as const;

function choice(value: string | null): DirectionChoice | null {
  return value === "cloudflare" || value === "resend" || value === "ses" || value === "none" ? value : null;
}

function fromRow(row: Row): OnboardingProgress {
  return {
    status: (ONBOARDING_STATUSES as readonly string[]).includes(row.status)
      ? (row.status as OnboardingStatus)
      : "open",
    step: readStep(row.currentStep) ?? "domain",
    // Connect isn't done because DNS once was.
    completed: row.completedSteps.filter(isOnboardingStep),
    choices: { receiving: choice(row.receivingProvider), sending: choice(row.sendingProvider) },
    domainId: row.domainId,
    addressId: row.addressId,
  };
}

function toRow(progress: OnboardingProgress) {
  return {
    status: progress.status,
    currentStep: progress.step,
    completedSteps: progress.completed,
    receivingProvider: progress.choices.receiving,
    sendingProvider: progress.choices.sending,
    domainId: progress.domainId,
    addressId: progress.addressId,
  };
}

type Database = Pick<Prisma.TransactionClient, "domain">;

const LIVE_ADDRESS = { retiredAt: null, deletedAt: null, archivedAt: null } as const;

/** The live domains, oldest first, with whether each has a provider and an address. */
async function setupDomains(database: Database): Promise<SetupDomain[]> {
  const domains = await database.domain.findMany({
    where: { lifecycle: "ACTIVE" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      receivingConnectionId: true,
      sendingConnectionId: true,
      _count: { select: { accounts: { where: LIVE_ADDRESS } } },
    },
  });
  return domains.map((domain) => ({
    id: domain.id,
    hasProvider: Boolean(domain.receivingConnectionId || domain.sendingConnectionId),
    hasAddress: domain._count.accounts > 0,
  }));
}

/** The progress as the owner sees it, with what the install has. */
function toView(progress: OnboardingProgress, domains: SetupDomain[], publicAddress: boolean): OnboardingView {
  const setup = setupStage(domains, progress.domainId);
  return {
    ...effectiveProgress(progress, setup),
    facts: { activeDomains: domains.length, publicAddress, stage: setup.stage },
  };
}

/** The stored progress (or a fresh run's) and what the install already has. */
export async function readOnboardingView(
  _ctx: RequestContext,
  input: { publicAddress: boolean },
): Promise<OnboardingView> {
  const [row, domains] = await Promise.all([
    prisma.onboardingProgress.findUnique({ where: { id: 1 }, select: ROW }),
    setupDomains(prisma),
  ]);
  const progress = row ? fromRow(row) : initialProgress(setupStage(domains, null).stage);
  return toView(progress, domains, input.publicAddress);
}

/** The stored row, made on the first change and locked, so concurrent changes go one after another. */
async function lockProgress(transaction: Prisma.TransactionClient): Promise<Row> {
  const { status } = initialProgress(setupStage(await setupDomains(transaction), null).stage);
  await transaction.$executeRaw`
    INSERT INTO public.onboarding_progress (id, status) VALUES (1, ${status})
    ON CONFLICT (id) DO NOTHING`;
  await transaction.$queryRaw`SELECT id FROM public.onboarding_progress WHERE id = 1 FOR UPDATE`;
  return transaction.onboardingProgress.findUniqueOrThrow({ where: { id: 1 }, select: ROW });
}

/** Saves one change with its audit event, and tells the owner's other devices. */
async function saveChange(
  transaction: Prisma.TransactionClient,
  ctx: RequestContext,
  row: Row,
  update: OnboardingUpdate,
): Promise<OnboardingProgress> {
  // A change is made to the progress as the owner saw it.
  const shown = effectiveProgress(fromRow(row), setupStage(await setupDomains(transaction), row.domainId));
  const saved = await transaction.onboardingProgress.update({
    where: { id: 1 },
    data: toRow(applyUpdate(shown, update)),
    select: ROW,
  });
  const progress = fromRow(saved);
  await appendAuditEvent(transaction, ctx, {
    action: "onboarding.update",
    targetType: "onboarding",
    targetId: null,
    reasonCode: `${progress.status}:${progress.step}`,
    safeMetadata: {
      ...(progress.choices.receiving ? { receivingProvider: progress.choices.receiving } : {}),
      ...(progress.choices.sending ? { sendingProvider: progress.choices.sending } : {}),
      ...(progress.domainId ? { domainId: progress.domainId } : {}),
      ...(progress.addressId ? { accountId: progress.addressId } : {}),
    },
  });
  await publish("settings", transaction);
  return progress;
}

/**
 * The install's first mailbox finishes the setup, wherever it was made. A
 * later one changes nothing: the setup may be open to add another domain.
 */
export async function finishWithFirstMailbox(ctx: RequestContext): Promise<void> {
  await prisma.$transaction(async (transaction) => {
    const mailboxes = await transaction.account.findMany({
      where: {
        ...LIVE_ADDRESS,
        domain: {
          lifecycle: "ACTIVE",
          OR: [{ receivingConnectionId: { not: null } }, { sendingConnectionId: { not: null } }],
        },
      },
      select: { id: true, domainId: true },
      take: 2,
    });
    if (mailboxes.length !== 1) return;
    const row = await lockProgress(transaction);
    if (row.status === "done") return;
    await saveChange(transaction, ctx, row, {
      domainId: mailboxes[0].domainId,
      addressId: mailboxes[0].id,
      complete: "address",
      step: "address",
      status: "done",
    });
  });
}

/**
 * Changes the progress in one transaction. The domain and address named must
 * be live.
 */
export async function updateOnboardingProgress(
  ctx: RequestContext,
  input: { update: OnboardingUpdate; publicAddress: boolean },
): Promise<OnboardingView> {
  const { update } = input;
  return prisma.$transaction(async (transaction) => {
    const row = await lockProgress(transaction);

    if (update.domainId) {
      const domain = await transaction.domain.findFirst({
        where: { id: update.domainId, lifecycle: "ACTIVE" },
        select: { id: true },
      });
      if (!domain) throw new OnboardingError("DOMAIN_NOT_FOUND");
    }
    if (update.addressId) {
      const address = await transaction.account.findFirst({
        where: { id: update.addressId, ...LIVE_ADDRESS },
        select: { id: true },
      });
      if (!address) throw new OnboardingError("ADDRESS_NOT_FOUND");
    }

    const progress = await saveChange(transaction, ctx, row, update);
    return toView(progress, await setupDomains(transaction), input.publicAddress);
  });
}
