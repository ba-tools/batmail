import type { RequestContext } from "@/platform/context";
/**
 * Provider calls still running for a domain name, in this process. A removal isn't finished, and the name can't be added again,
 * while any call for it may still change the provider: a call that outlived
 * its timeout keeps counting until it really ends. One web process makes
 * these calls (owner-initiated setup); across several processes
 * this needs a shared record instead.
 */
const running = new Map<string, number>();

function key(ctx: RequestContext, domainName: string) {
  return `${domainName.trim().toLowerCase()}`;
}

export function providerWorkRunning(ctx: RequestContext, domainName: string) {
  return (running.get(key(ctx, domainName)) ?? 0) > 0;
}

/** Counts `promise` as running for the name until it settles. */
export function trackProviderWork<T>(ctx: RequestContext, domainName: string, promise: Promise<T>): Promise<T> {
  const k = key(ctx, domainName);
  running.set(k, (running.get(k) ?? 0) + 1);
  const done = () => {
    const left = (running.get(k) ?? 1) - 1;
    if (left <= 0) running.delete(k);
    else running.set(k, left);
  };
  promise.then(done, done);
  return promise;
}

/** Counts work as running for the name until the returned release is called. */
export function beginProviderWork(ctx: RequestContext, domainName: string) {
  let release = () => {};
  void trackProviderWork(ctx, domainName, new Promise<void>((resolve) => (release = resolve)));
  return release;
}
