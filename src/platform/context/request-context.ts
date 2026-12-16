import crypto from "node:crypto";

/**
 * Who is acting. An install has one owner, so "signed in" is the only
 * permission: every signed-in request acts as the owner.
 */
export type ActorKind = "owner" | "worker" | "system";

/**
 * Passed to every use case and repository: who is acting, where the action
 * came from, the correlation ID that follows it through jobs, provider calls,
 * logs and the audit log, and the clock.
 */
export type RequestContext = {
  readonly actor: ActorKind;
  /** Where the action started, for the audit log: browser, worker, webhook, cli. */
  readonly source: string;
  readonly correlationId: string;
  now(): Date;
};

function systemClock() {
  return new Date();
}

export function createContext(input: {
  actor: ActorKind;
  source: string;
  correlationId?: string;
  now?: () => Date;
}): RequestContext {
  return {
    actor: input.actor,
    source: input.source,
    correlationId: input.correlationId ?? crypto.randomUUID(),
    now: input.now ?? systemClock,
  };
}

/** A signed-in request from the owner's browser. */
export function ownerContext(correlationId: string, source = "browser"): RequestContext {
  return createContext({ actor: "owner", source, correlationId });
}

/** Work the worker does on its own, such as running a job. */
export function workerContext(correlationId: string, source = "worker"): RequestContext {
  return createContext({ actor: "worker", source, correlationId });
}

/** Work started by the install itself: webhooks, scripts, schedules. */
export function systemContext(source: string, correlationId?: string): RequestContext {
  return createContext({ actor: "system", source, correlationId });
}

/** The same context with another correlation ID (a job started by a request). */
export function withCorrelationId(ctx: RequestContext, correlationId: string): RequestContext {
  return { ...ctx, correlationId };
}
