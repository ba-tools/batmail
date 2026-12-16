import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request, type Route, type TestInfo } from "@playwright/test";
import { signIn } from "./support/session";

// the pop-out composer against a stateful stand-in for the drafts API.

const hello = "01984d40-67d0-7bd1-bb56-34c144230101";
const sales = "01984d40-67d0-7bd1-bb56-34c144230102";
const messageId = "01984d40-67d0-7bd1-bb56-34c144230401";
const savedDraftId = "01984d40-67d0-7bd1-bb56-34c144230501";

type Draft = {
  id: string;
  accountId: string;
  revision: number;
  status: string;
  subject: string | null;
  textBody: string | null;
  htmlBody?: string | null;
  recipients: Array<{ type: string; address: string }>;
  attachments: Array<{ id: string; filename: string; contentType: string; sizeBytes: number; state: string; rejectReason: null; clientUploadKey: string }>;
};

type Server = {
  requests: Request[];
  drafts: Map<string, Draft>;
  /** The next PATCH is refused as if another tab saved first. */
  conflictOnce: boolean;
  /** GETs left before a checking file becomes ready. */
  checksLeft: number;
  /** The next upload is stored, but its answer never arrives. */
  dropNextUploadAnswer: boolean;
  /** The next read of a draft fails (no answer). */
  failNextDraftGet: boolean;
  /** Recipients on the suppression list: a send to them is refused. */
  suppressed: string[];
  /** Saving a draft fails, as with no connection. */
  failSaves: boolean;
  /** The From address can't send (its domain stopped sending). */
  cantSend: boolean;
};

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

async function mockServer(page: Page): Promise<Server> {
  const server: Server = { requests: [], drafts: new Map(), conflictOnce: false, checksLeft: 1, dropNextUploadAnswer: false, failNextDraftGet: false, suppressed: [], failSaves: false, cantSend: false };
  server.drafts.set(savedDraftId, {
    id: savedDraftId,
    accountId: hello,
    revision: 4,
    status: "ACTIVE",
    subject: "Saved thought",
    textBody: "A recoverable draft.",
    recipients: [{ type: "TO", address: "reader@example.com" }],
    attachments: [],
  });
  let created = 0;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    server.requests.push(request);
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (path === "/api/accounts") {
      return json(route, {
        data: [
          { id: hello, emailAddress: "hello@bat.example", displayName: "Bat Labs", isActive: true, domainId: "d1" },
          { id: sales, emailAddress: "sales@shop.example", displayName: null, isActive: true, domainId: "d2" },
        ],
      });
    }
    if (path === "/api/mailbox/summary") {
      return json(route, { data: { folders: { INBOX: 1 }, unread: 0, drafts: 1, unreadByAccount: {}, labels: [] } });
    }
    if (path === "/api/emails" && method === "GET") {
      return json(route, {
        data: [
          {
            id: messageId,
            accountId: hello,
            direction: "inbound",
            fromAddress: "Ada Lovelace <ada@example.com>",
            toAddresses: ["hello@bat.example"],
            ccAddresses: [],
            bccAddresses: [],
            subject: "The analytical engine notes",
            preview: "A calm update.",
            hasAttachments: false,
            isRead: true,
            labels: [],
            createdAt: "2026-11-14T09:00:00.000Z",
            folder: "INBOX",
            threadId: "t",
            account: { emailAddress: "hello@bat.example", displayName: "Bat Labs" },
            delivery: null,
          },
        ],
        pagination: { limit: 50, total: 1, hasMore: false, nextCursor: null },
      });
    }
    if (path === `/api/emails/${messageId}`) {
      return json(route, {
        data: {
          id: messageId,
          accountId: hello,
          direction: "inbound",
          fromAddress: "Ada Lovelace <ada@example.com>",
          toAddresses: ["hello@bat.example"],
          ccAddresses: [],
          bccAddresses: [],
          subject: "The analytical engine notes",
          textBody: "A calm update.",
          htmlBody: null,
          hasAttachments: false,
          isRead: true,
          labels: [],
          createdAt: "2026-11-14T09:00:00.000Z",
          folder: "INBOX",
          threadId: "t",
          account: { emailAddress: "hello@bat.example", displayName: "Bat Labs" },
          delivery: null,
          remoteContentBlocked: false,
          senderTrusted: false,
          canTrustSender: true,
          rfcMessageId: null,
          inReplyTo: null,
          references: [],
          headers: null,
          thread: [],
          attachments: [],
        },
      });
    }
    if (path === "/api/drafts" && method === "GET") {
      return json(route, {
        data: [...server.drafts.values()]
          .filter((draft) => draft.status === "ACTIVE")
          .map((draft) => ({
            ...draft,
            updatedAt: "2026-11-14T01:00:00.000Z",
            account: { emailAddress: "hello@bat.example", displayName: "Bat Labs" },
            recipients: draft.recipients.map((recipient, ordinal) => ({ ...recipient, ordinal })),
          })),
      });
    }
    if (path === "/api/drafts" && method === "POST") {
      const body = request.postDataJSON() as { accountId: string; mode: string };
      created += 1;
      const id = `01984d40-67d0-7bd1-bb56-${String(900000000000 + created)}`;
      const reply = body.mode === "reply" || body.mode === "replyAll";
      const forward = body.mode === "forward";
      // What the server builds: the original quoted, or forwarded with its files.
      const draft: Draft = {
        id,
        accountId: body.accountId,
        revision: 1,
        status: "ACTIVE",
        subject: reply ? "Re: The analytical engine notes" : forward ? "Fwd: The analytical engine notes" : "",
        textBody: null,
        htmlBody: reply
          ? "<p></p><p>On 14 Nov 2026, 09:00, Ada Lovelace &lt;ada@example.com&gt; wrote:</p><blockquote><p>The engine notes are attached.</p></blockquote>"
          : forward
            ? "<p></p><p>---------- Forwarded message ----------<br>From: Ada Lovelace &lt;ada@example.com&gt;</p><p>The engine notes are attached.</p>"
            : null,
        recipients: reply
          ? [
              { type: "TO", address: "Ada Lovelace <ada@example.com>" },
              ...(body.mode === "replyAll" ? [{ type: "CC", address: "grace@example.net" }] : []),
            ]
          : [],
        attachments: forward
          ? [{ id: "01984d40-67d0-7bd1-bb56-34c144230801", filename: "notes.pdf", contentType: "application/pdf", sizeBytes: 10240, state: "CHECKING", rejectReason: null, clientUploadKey: "forward-1" }]
          : [],
      };
      server.drafts.set(id, draft);
      return json(route, { data: { ...draft, ...(forward ? { forwardSkipped: 1 } : {}) } }, 201);
    }
    const draftMatch = path.match(/^\/api\/drafts\/([^/]+)(\/.*)?$/);
    if (draftMatch) {
      const draft = server.drafts.get(draftMatch[1]);
      if (!draft) return json(route, { error: "DRAFT_NOT_FOUND" }, 404);
      const rest = draftMatch[2] ?? "";
      if (!rest && method === "GET" && server.failNextDraftGet) {
        server.failNextDraftGet = false;
        return route.abort("connectionreset");
      }
      if (!rest && method === "GET") {
        if (draft.attachments.some((file) => file.state === "CHECKING")) {
          server.checksLeft -= 1;
          if (server.checksLeft < 0) {
            draft.attachments = draft.attachments.map((file) => ({ ...file, state: "READY" }));
          }
        }
        return json(route, { data: draft });
      }
      if (!rest && method === "PATCH") {
        if (server.failSaves) return json(route, { error: "Service unavailable" }, 503);
        const body = request.postDataJSON() as {
          expectedRevision: number;
          accountId: string;
          subject: string;
          html: string;
          recipients: Draft["recipients"];
        };
        if (server.conflictOnce || body.expectedRevision !== draft.revision) {
          if (server.conflictOnce) {
            server.conflictOnce = false;
            draft.revision += 1;
          }
          return json(route, { error: "DRAFT_REVISION_CONFLICT" }, 409);
        }
        draft.revision += 1;
        draft.accountId = body.accountId;
        draft.subject = body.subject;
        // The server derives the plain text from the HTML.
        draft.htmlBody = body.html;
        draft.recipients = body.recipients;
        return json(route, { data: draft });
      }
      if (!rest && method === "DELETE") {
        draft.status = "DISCARDED";
        return json(route, { success: true });
      }
      if (rest === "/send") {
        const expected = (request.postDataJSON() as { expectedRevision?: number } | null)?.expectedRevision;
        if (expected !== draft.revision) return json(route, { error: "DRAFT_REVISION_CONFLICT" }, 409);
        if (server.cantSend) return json(route, { error: "SENDING_ACCOUNT_NOT_FOUND" }, 404);
        const refused = (draft.recipients ?? [])
          .map((recipient: { address: string }) => recipient.address)
          .filter((address: string) => server.suppressed.includes(address));
        if (refused.length > 0) {
          return json(
            route,
            {
              error: "RECIPIENT_SUPPRESSED",
              suppressed: refused.map((address: string) => ({ address, reason: "BOUNCE", since: "2026-12-01T10:00:00.000Z" })),
            },
            409,
          );
        }
        return json(route, { data: { messageId: "sent-1", idempotentReplay: false } }, 202);
      }
      if (rest === "/attachments" && method === "POST") {
        const body = request.postData() ?? "";
        const field = (name: string) =>
          body.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`))?.[1] ?? "";
        const key = field("uploadKey");
        const expected = Number(field("expectedRevision"));
        const known = draft.attachments.find((file) => file.clientUploadKey === key);
        if (known) return json(route, { data: { revision: draft.revision, attachments: [known], replayed: true } });
        if (expected !== draft.revision) return json(route, { error: "DRAFT_REVISION_CONFLICT" }, 409);
        draft.revision += 1;
        const file = {
          id: `01984d40-67d0-7bd1-bb56-${String(800000000000 + draft.attachments.length)}`,
          filename: "notes.pdf",
          contentType: "application/pdf",
          sizeBytes: 2048,
          state: "CHECKING",
          rejectReason: null,
          clientUploadKey: key,
        };
        draft.attachments.push(file);
        if (server.dropNextUploadAnswer) {
          server.dropNextUploadAnswer = false;
          return route.abort("connectionreset");
        }
        return json(route, { data: { revision: draft.revision, attachments: [file], replayed: false } }, 201);
      }
    }
    return json(route, { data: {} });
  });
  return server;
}

const isPhone = (testInfo: TestInfo) => testInfo.project.name.startsWith("phone");

async function startCompose(page: Page, testInfo: TestInfo) {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  if (isPhone(testInfo)) {
    await page.getByRole("button", { name: "Compose" }).last().click();
  } else {
    await page.getByRole("banner").getByRole("button", { name: "Compose" }).click();
  }
  // The window's title follows the subject, so find it by what it holds.
  return page.getByRole("dialog").filter({ has: page.getByRole("combobox", { name: "From" }) });
}

function calls(server: Server, method: string, pattern: RegExp) {
  return server.requests.filter(
    (request) => request.method() === method && pattern.test(new URL(request.url()).pathname),
  );
}

async function expectAccessible(page: Page) {
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual([]);
}

let server: Server;
test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  server = await mockServer(page);
});

test("a new message asks who it's from, saves as you type, and queues on Send", async ({ page }, testInfo) => {
  const composer = await startCompose(page, testInfo);
  await expect(composer).toBeVisible();
  // Two addresses: the sender is never guessed.
  await expect(composer.getByText("Choose which of your addresses this message is from.")).toBeVisible();
  expect(calls(server, "POST", /^\/api\/drafts$/)).toHaveLength(0);
  await composer.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: "sales@shop.example" }).click();
  await expect.poll(() => calls(server, "POST", /^\/api\/drafts$/).length).toBe(1);
  expect(calls(server, "POST", /^\/api\/drafts$/)[0].postDataJSON()).toMatchObject({ accountId: sales, mode: "new" });

  await composer.getByLabel("To", { exact: true }).fill("grace@example.com,");
  await expect(composer.getByText("grace@example.com")).toBeVisible();
  await composer.getByLabel("Subject").fill("Compiler notes");
  const body = composer.getByRole("textbox", { name: "Message" });
  await body.click();
  await body.pressSequentially("Line one");
  await body.press("Enter");
  await body.pressSequentially("Line <two>");
  await expect(composer.getByText("Saved", { exact: true })).toBeVisible();
  const saved = calls(server, "PATCH", /^\/api\/drafts\//).at(-1)!.postDataJSON();
  // The composer sends HTML; the server derives the plain text.
  expect(saved).toMatchObject({
    accountId: sales,
    subject: "Compiler notes",
    html: "<p>Line one</p><p>Line &lt;two&gt;</p>",
    includeSignature: true,
    recipients: [{ type: "TO", address: "grace@example.com" }],
  });
  expect(saved).not.toHaveProperty("text");
  await expect(composer.getByText("Sending as sales@shop.example")).toBeVisible();
  await expectAccessible(page);

  await composer.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Queued to send. It shows as Sent once your email provider accepts it.")).toBeVisible();
  expect(calls(server, "POST", /\/send$/)).toHaveLength(1);
  // Sent at the exact revision this window last saved.
  const lastSaved = calls(server, "PATCH", /^\/api\/drafts\//).at(-1)!.postDataJSON().expectedRevision;
  expect(calls(server, "POST", /\/send$/)[0].postDataJSON()).toEqual({ expectedRevision: lastSaved + 1 });
  await expect(composer).toHaveCount(0);
});

test("a reply comes from the address that received the message", async ({ page }, testInfo) => {
  await page.goto(`/?message=${messageId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByRole("heading", { name: "The analytical engine notes" })).toBeVisible();
  await pane.getByRole("button", { name: "Reply", exact: true }).click();
  const composer = page.getByRole("dialog", { name: /Re: The analytical engine notes/ });
  await expect(composer).toBeVisible();
  expect(calls(server, "POST", /^\/api\/drafts$/)[0].postDataJSON()).toMatchObject({
    accountId: hello,
    mode: "reply",
    parentMessageId: messageId,
  });
  await expect(composer.getByText("Ada Lovelace", { exact: true })).toBeVisible();
  await expect(composer.getByText("Sending as Bat Labs <hello@bat.example>")).toBeVisible();
  if (isPhone(testInfo)) {
    // Full screen on a phone.
    const box = await composer.boundingBox();
    expect(box?.width).toBe(page.viewportSize()?.width);
  }
});

test("reply all quotes the original and copies the other recipients", async ({ page }) => {
  await page.goto(`/?message=${messageId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByRole("heading", { name: "The analytical engine notes" })).toBeVisible();
  await pane.getByRole("button", { name: "Reply all" }).click();
  const composer = page.getByRole("dialog", { name: /Re: The analytical engine notes/ });
  await expect(composer).toBeVisible();
  const sent = calls(server, "POST", /^\/api\/drafts$/)[0].postDataJSON() as Record<string, unknown>;
  expect(sent).toMatchObject({ accountId: hello, mode: "replyAll", parentMessageId: messageId });
  // The server writes the quote in the reader's own time zone.
  expect(typeof sent.timeZone).toBe("string");
  await expect(composer.getByText("grace@example.net")).toBeVisible();
  await expect(composer.getByText("Ada Lovelace <ada@example.com> wrote:", { exact: false })).toBeVisible();
  await expect(composer.locator("blockquote")).toContainText("The engine notes are attached.");
  await expectAccessible(page);
});

test("forward carries the original and its files, and says which were left out", async ({ page }) => {
  await page.goto(`/?message=${messageId}&messageAccountId=${hello}`);
  const pane = page.getByRole("region", { name: "Message" });
  await expect(pane.getByRole("heading", { name: "The analytical engine notes" })).toBeVisible();
  await pane.getByRole("button", { name: "Forward" }).click();
  const composer = page.getByRole("dialog", { name: /Fwd: The analytical engine notes/ });
  await expect(composer).toBeVisible();
  expect(calls(server, "POST", /^\/api\/drafts$/)[0].postDataJSON()).toMatchObject({ mode: "forward", parentMessageId: messageId });
  await expect(composer.getByText("---------- Forwarded message ----------")).toBeVisible();
  await expect(composer.getByText("notes.pdf")).toBeVisible();
  await expect(
    composer.getByText("Some of the original's files weren't forwarded: they're too large, or not safe to send."),
  ).toBeVisible();
  // The files were copied on the server; the browser uploaded nothing.
  expect(calls(server, "POST", /\/attachments$/)).toHaveLength(0);
  await expectAccessible(page);
});

test("files are checked before the message can be sent, within the limits", async ({ page }, testInfo) => {
  // Phase 2 acceptance: compose with an attachment at every size.
  const composer = await startCompose(page, testInfo);
  await composer.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: /hello@bat.example/ }).click();
  await composer.getByLabel("To", { exact: true }).fill("grace@example.com,");

  // Over 25 MB: refused at once, nothing uploaded.
  await composer.locator('input[type="file"]').setInputFiles({
    name: "huge.bin",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(25_000_001),
  });
  await expect(composer.getByText("Each file can be up to 25 MB.")).toBeVisible();
  expect(calls(server, "POST", /\/attachments$/)).toHaveLength(0);

  await composer.locator('input[type="file"]').setInputFiles({
    name: "notes.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.7 notes"),
  });
  await expect(composer.getByText("Checking", { exact: true })).toBeVisible();
  await expect(composer.getByRole("button", { name: "Send" })).toBeDisabled();
  await expect(composer.getByText(/Waiting for files to be checked/)).toBeVisible();
  await expect(composer.getByText("Checked", { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(composer.getByRole("button", { name: "Send" })).toBeEnabled();
  // The upload bumped the revision; the next save expects the new one, so it
  // saves cleanly instead of reporting a conflict.
  const before = server.drafts.get([...server.drafts.keys()].at(-1)!)!.revision;
  await composer.getByLabel("Subject").fill("With notes");
  await expect(composer.getByText("Saved", { exact: true })).toBeVisible();
  await expect(composer.getByText("This draft was changed in another tab or window.")).toHaveCount(0);
  const patches = calls(server, "PATCH", /^\/api\/drafts\//);
  expect(patches.at(-1)!.postDataJSON().expectedRevision).toBe(before);
  await composer.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Queued to send. It shows as Sent once your email provider accepts it.")).toBeVisible();
});

test("a draft changed elsewhere asks which version to keep", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the conflict flow");
  await page.goto("/?view=drafts");
  await page.getByRole("link", { name: /Saved thought/ }).click();
  const composer = page.getByRole("dialog", { name: "Saved thought" });
  const body = composer.getByRole("textbox", { name: "Message" });
  // A plain-text draft opens as text in the editor.
  await expect(body).toHaveText("A recoverable draft.");
  server.conflictOnce = true;
  await body.fill("My newer words.");
  await expect(composer.getByText("This draft was changed in another tab or window.")).toBeVisible();
  // Never silently overwritten: nothing more is saved until the reader chooses.
  await composer.getByRole("button", { name: "Keep this one" }).click();
  await expect(composer.getByText("Saved", { exact: true })).toBeVisible();
  const last = calls(server, "PATCH", /^\/api\/drafts\//).at(-1)!.postDataJSON();
  expect(last).toMatchObject({ expectedRevision: 5, html: "<p>My newer words.</p>" });
});

test("discarding a draft removes it, and c opens a new message", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "Uses the keyboard shortcut");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  await page.locator("body").press("c");
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer).toBeVisible();
  await composer.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: /hello@bat.example/ }).click();
  await expect.poll(() => calls(server, "POST", /^\/api\/drafts$/).length).toBe(1);
  await composer.getByRole("button", { name: "Discard draft" }).click();
  await expect(page.getByText("Draft discarded")).toBeVisible();
  expect(calls(server, "DELETE", /^\/api\/drafts\/[^/]+$/)).toHaveLength(1);
  await expect(composer).toHaveCount(0);
});

// Regressions.

async function newMessageFrom(page: Page, testInfo: TestInfo, address: RegExp) {
  const composer = await startCompose(page, testInfo);
  await composer.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: address }).click();
  await expect.poll(() => calls(server, "POST", /^\/api\/drafts$/).length).toBe(1);
  return composer;
}

test("a file attached after another tab saved is a conflict, never an overwrite", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the conflict flow");
  const composer = await newMessageFrom(page, testInfo, /hello@bat.example/);
  await composer.getByLabel("Subject").fill("Mine");
  await expect(composer.getByText("Saved", { exact: true })).toBeVisible();
  // Another tab saves the same draft.
  const draft = [...server.drafts.values()].at(-1)!;
  draft.revision += 1;
  draft.subject = "Theirs";
  await composer.locator('input[type="file"]').setInputFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7") });
  await expect(composer.getByText("This draft was changed in another tab or window.")).toBeVisible();
  await composer.getByLabel("Subject").fill("Mine, edited");
  await page.waitForTimeout(1500);
  // Nothing from this window was saved over the other tab's version.
  expect(draft.subject).toBe("Theirs");
  await expect(composer.getByRole("button", { name: "Send" })).toBeDisabled();
});

test("an upload whose answer is lost is found again, and stored once", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the upload flow");
  const composer = await newMessageFrom(page, testInfo, /hello@bat.example/);
  server.dropNextUploadAnswer = true;
  await composer.locator('input[type="file"]').setInputFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7") });
  // The composer asks the server and shows the stored file.
  await expect(composer.getByText("notes.pdf")).toBeVisible();
  await expect(composer.getByText(/may not have uploaded/)).toHaveCount(0);
  const draft = [...server.drafts.values()].at(-1)!;
  expect(draft.attachments).toHaveLength(1);
  // Its revision is adopted, so the next save goes through cleanly.
  await composer.getByLabel("Subject").fill("After the lost answer");
  await expect(composer.getByText("Saved", { exact: true })).toBeVisible();
});

// More regressions.

test("retrying an unconfirmed upload after another tab saved is a conflict", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the upload flow");
  const composer = await newMessageFrom(page, testInfo, /hello@bat.example/);
  // The upload is stored, but neither its answer nor the check afterwards arrives.
  server.dropNextUploadAnswer = true;
  server.failNextDraftGet = true;
  await composer.locator('input[type="file"]').setInputFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7") });
  await expect(composer.getByText(/may not have uploaded/)).toBeVisible();
  await expect(composer.getByRole("button", { name: "Send" })).toBeDisabled();
  // Meanwhile another tab saves the draft.
  const draft = [...server.drafts.values()].at(-1)!;
  draft.revision += 1;
  draft.subject = "Theirs";
  await composer.getByRole("button", { name: "Try again" }).click();
  // The replay reports a revision this window didn't make: a conflict, never adoption.
  await expect(composer.getByText("This draft was changed in another tab or window.")).toBeVisible();
  expect(draft.attachments).toHaveLength(1);
  // Taking the other version also resolves the stored upload.
  await composer.getByRole("button", { name: "Use that version" }).click();
  await expect(composer.getByLabel("Subject")).toHaveValue("Theirs");
  await expect(composer.getByText(/may not have uploaded/)).toHaveCount(0);
  await expect(composer.getByText("notes.pdf")).toBeVisible();
});

test("retrying an unconfirmed upload with no other change adopts it cleanly", async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), "One viewport is enough for the upload flow");
  const composer = await newMessageFrom(page, testInfo, /hello@bat.example/);
  server.dropNextUploadAnswer = true;
  server.failNextDraftGet = true;
  await composer.locator('input[type="file"]').setInputFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7") });
  await composer.getByRole("button", { name: "Try again" }).click();
  await expect(composer.getByText("notes.pdf")).toBeVisible();
  const draft = [...server.drafts.values()].at(-1)!;
  expect(draft.attachments).toHaveLength(1);
  await composer.getByLabel("Subject").fill("Clean");
  await expect(composer.getByText("Saved", { exact: true })).toBeVisible();
  expect(draft.subject).toBe("Clean");
});

test("a send to an address on the suppression list is refused, naming it", async ({ page }, testInfo) => {
  server.suppressed = ["gone@example.com"];
  const composer = await startCompose(page, testInfo);
  await composer.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: "sales@shop.example" }).click();
  await composer.getByLabel("To", { exact: true }).fill("gone@example.com,");
  await composer.getByLabel("Subject").fill("Still there?");
  await expect(composer.getByText("Saved", { exact: true })).toBeVisible();
  await composer.getByRole("button", { name: "Send" }).click();
  await expect(
    page.getByText(
      "Can't send to gone@example.com: earlier mail to it bounced or was reported as spam. Remove it, or take it off the suppression list in Deliverability.",
    ),
  ).toBeVisible();
  // Nothing was sent; the message stays open to fix.
  await expect(composer).toBeVisible();
});

test("closing while the latest changes aren't saved says so and keeps the message open", async ({ page }, testInfo) => {
  const composer = await startCompose(page, testInfo);
  await composer.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: "sales@shop.example" }).click();
  await composer.getByLabel("Subject").fill("First thought");
  await expect(composer.getByText("Saved", { exact: true })).toBeVisible();
  server.failSaves = true;
  await composer.getByLabel("Subject").fill("Second thought");
  await composer.getByRole("button", { name: "Close" }).click();
  await expect(
    page.getByText("The latest changes aren't saved yet. Check your connection, then close again."),
  ).toBeVisible();
  await expect(composer).toBeVisible();
  await expect(composer.getByLabel("Subject")).toHaveValue("Second thought");
  // Once saving works again, closing closes.
  server.failSaves = false;
  await composer.getByRole("button", { name: "Close" }).click();
  await expect(composer).toHaveCount(0);
  expect(server.drafts.get(calls(server, "PATCH", /^\/api\/drafts\//).at(-1)!.url().split("/").at(-1)!)?.subject).toBe(
    "Second thought",
  );
});

test("a send from an address that can't send right now says what to check", async ({ page }, testInfo) => {
  server.cantSend = true;
  const composer = await startCompose(page, testInfo);
  await composer.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: "sales@shop.example" }).click();
  await composer.getByLabel("To", { exact: true }).fill("grace@example.com,");
  await composer.getByLabel("Subject").fill("Hello");
  await expect(composer.getByText("Saved", { exact: true })).toBeVisible();
  await composer.getByRole("button", { name: "Send" }).click();
  await expect(
    page.getByText("This address can't send right now. Check its domain in Addresses and domains."),
  ).toBeVisible();
  await expect(composer).toBeVisible();
});

test("each new message carries its own retry key, so a create sent again is one draft", async ({ page }, testInfo) => {
  const first = await startCompose(page, testInfo);
  await first.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: "sales@shop.example" }).click();
  await expect.poll(() => calls(server, "POST", /^\/api\/drafts$/).length).toBe(1);
  await first.getByRole("button", { name: "Close" }).click();
  await expect(first).toHaveCount(0);

  const second = await startCompose(page, testInfo);
  await second.getByRole("combobox", { name: "From" }).click();
  await page.getByRole("option", { name: "hello@bat.example" }).click();
  await expect.poll(() => calls(server, "POST", /^\/api\/drafts$/).length).toBe(2);
  const keys = calls(server, "POST", /^\/api\/drafts$/).map(
    (request) => (request.postDataJSON() as { clientIdempotencyKey: string }).clientIdempotencyKey,
  );
  for (const key of keys) {
    expect(key.length).toBeGreaterThanOrEqual(8);
    expect(key.length).toBeLessThanOrEqual(128);
  }
  expect(new Set(keys).size).toBe(2);
});
