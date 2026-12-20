import { describe, expect, it } from "vitest";
import { backupsStayOnThisMachine } from "@/modules/operations/domain/backup-settings";

describe("where backups are kept", () => {
  const ownStorage = "http://s3:8333";

  it("keeps a folder on this machine", () => {
    expect(backupsStayOnThisMachine("FOLDER", null, ownStorage)).toBe(true);
    expect(backupsStayOnThisMachine("FOLDER", "https://s3.example.com", "https://r2.example.com")).toBe(true);
  });

  it("keeps a bucket in the install's own storage on this machine", () => {
    expect(backupsStayOnThisMachine("BUCKET", null, ownStorage)).toBe(true);
    expect(backupsStayOnThisMachine("BUCKET", "", ownStorage)).toBe(true);
    expect(backupsStayOnThisMachine("BUCKET", null, undefined)).toBe(true);
  });

  it("counts loopback and one-word addresses as this machine", () => {
    for (const endpoint of [
      "http://localhost:9000",
      "http://127.0.0.1:9000",
      "http://[::1]:9000",
      "http://minio:9000",
      "http://host.docker.internal:9000",
      "http://storage.localhost",
    ]) {
      expect(backupsStayOnThisMachine("BUCKET", endpoint, ownStorage), endpoint).toBe(true);
    }
  });

  it("counts another service as elsewhere", () => {
    expect(backupsStayOnThisMachine("BUCKET", "https://s3.example.com", ownStorage)).toBe(false);
    expect(backupsStayOnThisMachine("BUCKET", "http://192.168.0.10:9000", ownStorage)).toBe(false);
    // The install's own storage, when it is itself a hosted service.
    expect(backupsStayOnThisMachine("BUCKET", null, "https://example.r2.cloudflarestorage.com")).toBe(false);
  });

  it("treats an address it can't read as this machine, the safe side", () => {
    expect(backupsStayOnThisMachine("BUCKET", "not an address", ownStorage)).toBe(true);
  });
});
