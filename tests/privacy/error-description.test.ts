import { describe, expect, it } from "vitest";
import { describeErrorForLog } from "@/platform/telemetry/safe-logging";

describe("describing an unexpected error for the log", () => {
  it("names the broken database rule and where in our code it failed, never the error text", () => {
    const error = new Error(
      'new row for relation "draft_attachments" violates check constraint "draft_attachments_ready_is_clean_check" (sender ada@example.com, subject launch plans)',
    );
    Object.assign(error, { code: "P2004" });
    error.stack = [
      "Error: hidden",
      "    at checkDraftAttachment (/app/src/modules/drafts/infrastructure/draft-attachments.ts:412:11)",
      "    at async handleWorkerJob (file:///app/src/worker/handlers.ts:250:7)",
      "    at async Object.$transaction (/app/node_modules/@prisma/client/runtime/client.js:1:200)",
      "    at /app/src/worker/handlers.ts:90:3",
      "    at extra (/app/src/worker/main.ts:1:1)",
    ].join("\n");

    const described = describeErrorForLog(error);

    expect(described).toEqual({
      name: "Error",
      code: "P2004",
      rule: "draft_attachments_ready_is_clean_check",
      at: [
        "checkDraftAttachment (src/modules/drafts/infrastructure/draft-attachments.ts:412:11)",
        "async handleWorkerJob (src/worker/handlers.ts:250:7)",
        "src/worker/handlers.ts:90:3",
      ],
    });
    const logged = JSON.stringify(described);
    expect(logged).not.toContain("ada@example.com");
    expect(logged).not.toContain("launch plans");
    expect(logged).not.toContain("/app/");
  });

  it("finds a rule named in Prisma's meta, and leaves out what isn't an Error", () => {
    const error = Object.assign(new Error("Unique constraint failed"), {
      meta: { target: "uq_jobs_queue_idempotency", constraint: "jobs_payload_object_check" },
    });
    error.stack = "Error: x";
    expect(describeErrorForLog(error)).toEqual({ name: "Error", rule: "jobs_payload_object_check" });
    expect(describeErrorForLog("plain text with ada@example.com")).toEqual({ type: "string" });
  });
});
