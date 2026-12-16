import crypto from "node:crypto";
import { ownerContext, systemContext, workerContext, type RequestContext } from "@/platform/context";

/** The owner acting from a test, with a fresh correlation id each call. */
export function testContext(source = "test"): RequestContext {
  return ownerContext(crypto.randomUUID(), source);
}

export function testWorkerContext(): RequestContext {
  return workerContext(crypto.randomUUID(), "test-worker");
}

export function testSystemContext(source = "test-system"): RequestContext {
  return systemContext(source, crypto.randomUUID());
}
