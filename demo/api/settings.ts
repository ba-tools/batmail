// Settings, signed-in browsers, devices, the guided setup and operations.

import { applyUpdate, type OnboardingUpdate, type OnboardingView } from "@/modules/onboarding/domain/onboarding";
import { backupsStayOnThisMachine } from "@/modules/operations/domain/backup-settings";
import { APP_VERSION } from "@/platform/config/version";
import { ago, domains } from "./world";
import { ok, type Handler } from "./reply";

let onboarding: OnboardingView = {
  status: "done",
  step: "address",
  completed: ["domain", "connect", "address"],
  choices: { receiving: "resend", sending: "resend" },
  domainId: domains[0]!.id,
  addressId: null,
  facts: { activeDomains: domains.length, publicAddress: true, stage: "ready" },
};

const privacy = { remoteContent: "block" as "block" | "load" };
const trash = { trashRetentionDays: 30 as number | null };

const backups = {
  enabled: true,
  destination: "FOLDER" as "FOLDER" | "BUCKET",
  folderPath: null as string | null,
  defaultFolder: "/backups",
  bucketName: null as string | null,
  bucketPrefix: null as string | null,
  bucketEndpoint: null as string | null,
  bucketRegion: null as string | null,
  bucketAccessKeyId: null as string | null,
  bucketSecretStored: false,
  keepCount: 7,
  last: {
    startedAt: ago(9 * 60),
    finishedAt: ago(9 * 60 - 1),
    result: "SUCCEEDED",
    fileName: "/backups/batmail-scheduled-demo.backup",
    bytes: 6_291_456,
    errorCode: null,
  },
  running: false,
  staysHere: true,
};

const devices = [
  {
    id: "demo-device-1",
    name: "Phone",
    enabled: true,
    contentMode: "SENDER_AND_SUBJECT" as const,
    lastSeenAt: ago(45),
  },
];

const sessions = [
  { id: "demo-session-1", deviceLabel: "This browser", createdAt: ago(3 * 24 * 60), lastSeenAt: ago(0), current: true },
  {
    id: "demo-session-2",
    deviceLabel: "Safari on iPhone",
    createdAt: ago(12 * 24 * 60),
    lastSeenAt: ago(50),
    current: false,
  },
];

/** The guided setup as the demo starts: done. */
export const demoOnboarding = () => onboarding;

export const settingsRoutes: Handler = (call) => {
  const [first, second] = call.parts;
  const { method, body } = call;

  if (first === "onboarding") {
    if (method === "PATCH" && body)
      onboarding = { ...applyUpdate(onboarding, body as OnboardingUpdate), facts: onboarding.facts };
    return ok({ data: onboarding });
  }
  if (first === "session") {
    if (!second && method === "GET") return ok({ data: sessions });
    if (!second && method === "DELETE") {
      return { status: 403, body: { error: "DEMO" }, notice: "This is a demo: there's no account to sign out of." };
    }
    const keep =
      second === "others" ? sessions.filter((each) => each.current) : sessions.filter((each) => each.id !== second);
    sessions.splice(0, sessions.length, ...keep);
    return { status: 204 };
  }
  if (first === "devices") {
    if (!second && method === "GET") return ok({ data: devices });
    if (!second && method === "POST") {
      return { status: 403, body: { error: "DEMO" }, notice: "This is a demo: notifications need your own install." };
    }
    const device = devices.find((each) => each.id === second);
    if (device && method === "PATCH") Object.assign(device, body);
    if (device && method === "DELETE") devices.splice(devices.indexOf(device), 1);
    return ok({ data: device ?? null });
  }
  if (first === "push" && second === "config") return { status: 200, body: { enabled: false, publicKey: null } };
  if (first === "privacy") {
    if (method !== "GET" && body?.remoteContent) privacy.remoteContent = body.remoteContent as "block" | "load";
    return ok({ data: privacy });
  }
  if (first === "settings" && second === "trash-retention") {
    if (method === "PUT" && body && "trashRetentionDays" in body)
      trash.trashRetentionDays = body.trashRetentionDays as number | null;
    return ok({ data: trash });
  }
  if (first === "operations") {
    if (second === "warnings") return ok({ data: [] });
    if (second === "updates") {
      return ok({
        data: {
          enabled: true,
          currentVersion: APP_VERSION,
          checkedAt: ago(120),
          errorCode: null,
          latest: null,
          newer: false,
        },
      });
    }
    if (second === "backups" && call.parts[2] === "run") {
      backups.last = { ...backups.last, startedAt: ago(0), finishedAt: ago(0) };
      return { status: 202, body: { data: { queued: true } }, notice: "This is a demo: no backup was written." };
    }
    if (second === "backups") {
      if (method === "PUT" && body) {
        Object.assign(backups, body, {
          bucketSecretStored: Boolean(body.bucketSecretAccessKey) || backups.bucketSecretStored,
        });
        delete (backups as Record<string, unknown>).bucketSecretAccessKey;
        // The demo's install keeps its own storage beside it, as a default install does.
        backups.staysHere = backupsStayOnThisMachine(backups.destination, backups.bucketEndpoint, "http://s3:8333");
      }
      return ok({ data: backups });
    }
  }
  if (first === "health") return ok({ status: "ok" });
  return null;
};
