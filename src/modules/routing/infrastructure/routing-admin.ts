import { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { prisma } from "@/platform/db/prisma";
import { lockDomainShared } from "@/modules/domains";
import { runAuditedMutation } from "@/platform/audit/infrastructure/audit-events";
import { loadRoutingConfig } from "@/modules/routing/infrastructure/routing-config";
import {
  planRouting,
  type RecipientRoute,
  type RoutingActionName,
} from "@/modules/routing/domain/routing";

/**
 * The owner's routing settings per domain: a catch-all, aliases and
 * ordered rules. Every change takes the domain's lock shared (an archive or
 * delete can't cross it), works only on an active domain, and is audited in
 * its transaction.
 */

export type RoutingErrorCode =
  | "DOMAIN_NOT_FOUND"
  | "ADDRESS_NOT_FOUND"
  | "ALIAS_NOT_FOUND"
  | "RULE_NOT_FOUND"
  | "NAME_TAKEN"
  | "FORWARD_TO_OWN_DOMAIN"
  | "REJECT_NEEDS_CONDITION"
  | "RULES_CHANGED";

export class RoutingError extends Error {
  constructor(public readonly code: RoutingErrorCode) {
    super(code);
    this.name = "RoutingError";
  }
  get status() {
    if (this.code.endsWith("_NOT_FOUND")) return 404;
    if (this.code === "NAME_TAKEN" || this.code === "RULES_CHANGED") return 409;
    return 422;
  }
}

export interface RuleInput {
  enabled: boolean;
  matchRecipient: string | null;
  matchFrom: string | null;
  matchSubject: string | null;
  action: RoutingActionName;
  accountId: string | null;
  forwardTo: string | null;
  label: string | null;
  skipInbox: boolean;
}

const ruleSelection = {
  id: true,
  position: true,
  enabled: true,
  matchRecipient: true,
  matchFrom: true,
  matchSubject: true,
  action: true,
  accountId: true,
  forwardTo: true,
  label: true,
  skipInbox: true,
} satisfies Prisma.RoutingRuleSelect;

type Tx = Prisma.TransactionClient;

async function liveDomain(transaction: Tx, ctx: RequestContext, domainId: string) {
  await lockDomainShared(transaction, ctx, domainId);
  const domain = await transaction.domain.findFirst({
    where: { id: domainId, lifecycle: "ACTIVE" },
    select: { id: true, name: true },
  });
  if (!domain) throw new RoutingError("DOMAIN_NOT_FOUND");
  return domain;
}

async function domainAddress(transaction: Tx, ctx: RequestContext, domainId: string, accountId: string) {
  const account = await transaction.account.findFirst({
    where: { id: accountId, domainId, deletedAt: null, archivedAt: null },
    select: { id: true },
  });
  if (!account) throw new RoutingError("ADDRESS_NOT_FOUND");
}

/** Everything the Routing screen shows: active domains and their settings. */
export async function readRouting(ctx: RequestContext) {
  const domains = await prisma.domain.findMany({
    where: { lifecycle: "ACTIVE" },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      receivingEnabled: true,
      catchAllAccountId: true,
      accounts: {
        where: { deletedAt: null, archivedAt: null },
        orderBy: { emailAddress: "asc" },
        select: { id: true, emailAddress: true, displayName: true, isActive: true },
      },
      aliases: {
        orderBy: { emailAddress: "asc" },
        select: { id: true, emailAddress: true, accountId: true },
      },
      routingRules: {
        orderBy: [{ position: "asc" }, { createdAt: "asc" }],
        select: ruleSelection,
      },
    },
  });
  return domains.map(({ accounts, routingRules, ...domain }) => ({
    ...domain,
    addresses: accounts,
    rules: routingRules,
  }));
}

export async function setCatchAll(ctx: RequestContext, domainId: string, accountId: string | null) {
  return runAuditedMutation(
    ctx, async (transaction) => {
      await liveDomain(transaction, ctx, domainId);
      if (accountId) await domainAddress(transaction, ctx, domainId, accountId);
      await transaction.domain.update({
        where: { id: domainId },
        data: { catchAllAccountId: accountId },
      });
      return { domainId, accountId };
    },
    {
      action: accountId ? "routing.catch_all.set" : "routing.catch_all.clear",
      targetType: "domain",
      targetId: domainId,
      safeMetadata: accountId ? { accountId } : undefined,
      recovery: { reversible: true },
    },
  );
}

export async function addAlias(ctx: RequestContext, accountId: string, name: string) {
  return runAuditedMutation(
    ctx, async (transaction) => {
      const account = await transaction.account.findFirst({
        where: { id: accountId, deletedAt: null, archivedAt: null },
        select: { id: true, domainId: true },
      });
      if (!account) throw new RoutingError("ADDRESS_NOT_FOUND");
      const domain = await liveDomain(transaction, ctx, account.domainId);
      const emailAddress = `${name.toLowerCase()}@${domain.name.toLowerCase()}`;
      const taken =
        (await transaction.account.count({
          where: {
            domainId: domain.id,
            emailAddress: { equals: emailAddress, mode: "insensitive" },
            deletedAt: null,
            archivedAt: null,
          },
        })) +
        (await transaction.addressAlias.count({
          where: { domainId: domain.id, emailAddress },
        }));
      if (taken > 0) throw new RoutingError("NAME_TAKEN");
      return transaction.addressAlias.create({
        data: { domainId: domain.id, accountId, emailAddress },
        select: { id: true, emailAddress: true, accountId: true },
      });
    },
    {
      action: "routing.alias.create",
      targetType: "address_alias",
      targetId: (alias) => alias.id,
      safeMetadata: { accountId },
      recovery: { reversible: true },
    },
  );
}

export async function removeAlias(ctx: RequestContext, aliasId: string) {
  return runAuditedMutation(
    ctx, async (transaction) => {
      const alias = await transaction.addressAlias.findFirst({
        where: { id: aliasId },
        select: { id: true, domainId: true, accountId: true },
      });
      if (!alias) throw new RoutingError("ALIAS_NOT_FOUND");
      await liveDomain(transaction, ctx, alias.domainId);
      await transaction.addressAlias.delete({ where: { id: alias.id } });
      return alias;
    },
    {
      action: "routing.alias.delete",
      targetType: "address_alias",
      targetId: aliasId,
      safeMetadata: (alias) => ({ accountId: alias.accountId }),
      recovery: { reversible: true },
    },
  );
}

/**
 * A rule as stored: blank conditions are none, a rule that rejects needs at
 * least one (rejecting all of a domain's mail is never one click away), and
 * nothing is forwarded to a domain of this install, which would come
 * straight back (the forwarding-loop guard's first half).
 */
async function storedRule(transaction: Tx, ctx: RequestContext, domainId: string, input: RuleInput) {
  const blank = (value: string | null) => (value && value.trim() ? value.trim() : null);
  const rule = {
    enabled: input.enabled,
    matchRecipient: blank(input.matchRecipient)?.toLowerCase() ?? null,
    matchFrom: blank(input.matchFrom),
    matchSubject: blank(input.matchSubject),
    action: input.action,
    accountId: input.action === "REJECT" ? null : input.accountId,
    forwardTo: input.action === "FORWARD" ? blank(input.forwardTo)?.toLowerCase() ?? null : null,
    label: input.action === "DELIVER" ? blank(input.label) : null,
    skipInbox: input.action === "DELIVER" ? input.skipInbox : false,
  };
  if (rule.action === "REJECT" && !rule.matchRecipient && !rule.matchFrom && !rule.matchSubject) {
    throw new RoutingError("REJECT_NEEDS_CONDITION");
  }
  if (rule.accountId) await domainAddress(transaction, ctx, domainId, rule.accountId);
  if (rule.action === "FORWARD") {
    if (!rule.accountId || !rule.forwardTo) throw new RoutingError("ADDRESS_NOT_FOUND");
    const target = rule.forwardTo.slice(rule.forwardTo.lastIndexOf("@") + 1);
    const own = await transaction.domain.count({
      where: {
        lifecycle: { not: "DELETED" },
        name: { equals: target, mode: "insensitive" },
      },
    });
    if (own > 0) throw new RoutingError("FORWARD_TO_OWN_DOMAIN");
  }
  return rule;
}

export async function createRule(ctx: RequestContext, domainId: string, input: RuleInput) {
  return runAuditedMutation(
    ctx, async (transaction) => {
      await liveDomain(transaction, ctx, domainId);
      const data = await storedRule(transaction, ctx, domainId, input);
      const last = await transaction.routingRule.aggregate({
        where: { domainId },
        _max: { position: true },
      });
      return transaction.routingRule.create({
        data: {
          ...data,
          domainId,
          position: (last._max.position ?? -1) + 1,
        },
        select: ruleSelection,
      });
    },
    {
      action: "routing.rule.create",
      targetType: "routing_rule",
      targetId: (rule) => rule.id,
      safeMetadata: (rule) => ({ domainId, routingAction: rule.action }),
      recovery: { reversible: true },
    },
  );
}

async function findRule(transaction: Tx, ctx: RequestContext, ruleId: string) {
  const rule = await transaction.routingRule.findFirst({
    where: { id: ruleId },
    select: { id: true, domainId: true },
  });
  if (!rule) throw new RoutingError("RULE_NOT_FOUND");
  await liveDomain(transaction, ctx, rule.domainId);
  return rule;
}

export async function updateRule(ctx: RequestContext, ruleId: string, input: RuleInput) {
  return runAuditedMutation(
    ctx, async (transaction) => {
      const rule = await findRule(transaction, ctx, ruleId);
      const data = await storedRule(transaction, ctx, rule.domainId, input);
      return transaction.routingRule.update({
        where: { id: rule.id },
        data,
        select: { ...ruleSelection, domainId: true },
      });
    },
    {
      action: "routing.rule.update",
      targetType: "routing_rule",
      targetId: ruleId,
      safeMetadata: (rule) => ({ domainId: rule.domainId, routingAction: rule.action }),
      recovery: { reversible: true },
    },
  );
}

export async function deleteRule(ctx: RequestContext, ruleId: string) {
  return runAuditedMutation(
    ctx, async (transaction) => {
      const rule = await findRule(transaction, ctx, ruleId);
      await transaction.routingRule.delete({ where: { id: rule.id } });
      return rule;
    },
    {
      action: "routing.rule.delete",
      targetType: "routing_rule",
      targetId: ruleId,
      safeMetadata: (rule) => ({ domainId: rule.domainId }),
      recovery: { reversible: false },
    },
  );
}

/** Puts a domain's rules in the given order: every rule, each once. */
export async function reorderRules(ctx: RequestContext, domainId: string, ruleIds: string[]) {
  return runAuditedMutation(
    ctx, async (transaction) => {
      await liveDomain(transaction, ctx, domainId);
      const rules = await transaction.routingRule.findMany({
        where: { domainId },
        select: { id: true },
      });
      const known = new Set(rules.map((rule) => rule.id));
      if (
        ruleIds.length !== known.size ||
        new Set(ruleIds).size !== ruleIds.length ||
        ruleIds.some((id) => !known.has(id))
      ) {
        throw new RoutingError("RULES_CHANGED");
      }
      for (const [position, id] of ruleIds.entries()) {
        await transaction.routingRule.update({ where: { id }, data: { position } });
      }
      return { domainId, count: ruleIds.length };
    },
    {
      action: "routing.rule.reorder",
      targetType: "domain",
      targetId: domainId,
      safeMetadata: (result) => ({ ruleCount: result.count }),
      recovery: { reversible: true },
    },
  );
}

/**
 * Where mail would go now (the "try an address" check): the same decision
 * the worker makes, without anything being received.
 */
export async function tryRoute(
  ctx: RequestContext,
  domainId: string,
  mail: { recipient: string; from: string | null; subject: string | null },
): Promise<RecipientRoute> {
  const config = await loadRoutingConfig(ctx, domainId);
  if (!config) throw new RoutingError("DOMAIN_NOT_FOUND");
  const recipient = mail.recipient.includes("@")
    ? mail.recipient
    : `${mail.recipient}@${config.domainName}`;
  return planRouting(config, { recipients: [recipient], from: mail.from, subject: mail.subject }).routes[0];
}
