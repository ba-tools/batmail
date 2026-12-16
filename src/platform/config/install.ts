import { InvalidEnvironmentError, type EnvironmentSource } from "@/platform/config/environment";

const INSTALL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** This install's stable random ID (INSTALL_ID), written once by `npm run init`. */
export function parseInstallId(environment: EnvironmentSource): string {
  const value = environment.INSTALL_ID?.trim();
  if (!value || !INSTALL_ID_PATTERN.test(value)) {
    throw new InvalidEnvironmentError("install", ["INSTALL_ID"]);
  }
  return value.toLowerCase();
}

let cached: string | undefined;

export function getInstallId(): string {
  cached ??= parseInstallId(process.env);
  return cached;
}
