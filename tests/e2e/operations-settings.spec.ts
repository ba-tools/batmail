import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import { signIn } from "./support/session";

// Settings → Backups and Updates, against a stand-in for
// their routes (the services behind them have their own database tests).

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

type BackupView = Record<string, unknown> & { running: boolean };

function backupView(): BackupView {
  return {
    enabled: true,
    destination: "FOLDER",
    folderPath: null,
    defaultFolder: "/backups",
    bucketName: null,
    bucketPrefix: null,
    bucketEndpoint: null,
    bucketRegion: null,
    bucketAccessKeyId: null,
    bucketSecretStored: false,
    keepCount: 7,
    last: {
      startedAt: "2026-12-10T03:00:00.000Z",
      finishedAt: "2026-12-10T03:00:04.000Z",
      result: "SUCCEEDED",
      fileName: "/backups/batmail-scheduled-20261210T030000Z.backup",
      bytes: 5_452_595,
      errorCode: null,
    },
    running: false,
    staysHere: true,
  };
}


async function mockOperations(page: Page) {
  const state = {
    backups: backupView(),
    puts: [] as Record<string, unknown>[],
    runs: 0,
    updates: {
      enabled: true,
      currentVersion: "1.0.0",
      checkedAt: "2026-12-10T01:00:00.000Z",
      errorCode: null,
      latest: {
        version: "1.1.0",
        url: "https://github.com/ba-tools/batmail/releases/tag/v1.1.0",
        publishedAt: null,
      } as { version: string; url: string; publishedAt: string | null } | null,
      newer: true,
    },
  };
  await page.route("**/api/operations/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/api/operations/backups" && method === "GET") return json(route, { data: state.backups });
    if (path === "/api/operations/backups" && method === "PUT") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.puts.push(body);
      if (body.destination === "BUCKET" && !body.bucketName) return json(route, { code: "BUCKET_NAME_REQUIRED" }, 400);
      const secret = typeof body.bucketSecretAccessKey === "string" && body.bucketSecretAccessKey !== "";
      const { bucketSecretAccessKey: _secret, ...rest } = body;
      void _secret;
      state.backups = {
        ...state.backups,
        ...rest,
        bucketSecretStored: Boolean(state.backups.bucketSecretStored) || secret,
        // As the server decides it: another service's address is away from this machine.
        staysHere: rest.destination === "FOLDER" || !rest.bucketEndpoint,
      };
      return json(route, { data: state.backups });
    }
    if (path === "/api/operations/backups/run") {
      state.runs += 1;
      state.backups = { ...state.backups, running: true };
      return json(route, { data: { queued: true } }, 202);
    }
    if (path === "/api/operations/updates") return json(route, { data: state.updates });
    return json(route, { error: "Not found" }, 404);
  });
  return state;
}

async function expectAccessible(page: Page) {
  await page.waitForTimeout(300);
  const results = await new AxeBuilder({ page }).include("main").analyze();
  expect(results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""))).toEqual(
    [],
  );
}

// The development server compiles Settings on first visit while other
// projects run: give the first load time.
test.describe.configure({ timeout: 90_000 });

async function openSettings(page: Page) {
  await page.goto("/admin/settings");
  for (const id of ["settings-backups", "settings-updates"]) {
    await expect(page.getByTestId(id).locator("p, ul, form").nth(1)).toBeVisible({ timeout: 45_000 });
  }
}

let state: Awaited<ReturnType<typeof mockOperations>>;
test.beforeEach(async ({ context, page, baseURL }) => {
  await signIn(context, baseURL!);
  state = await mockOperations(page);
});

test("Backups shows the last backup, saves where they go, and backs up now", async ({ page }) => {
  await openSettings(page);
  const section = page.getByRole("region", { name: "Backups" });
  await expect(section.getByText(/Last backup .*5\.2 MB/)).toBeVisible();
  await expect(section.getByText("Saved as /backups/batmail-scheduled-20261210T030000Z.backup")).toBeVisible();
  // Kept beside Batmail, it says so plainly.
  const where = section.getByTestId("backups-where");
  await expect(where).toHaveText(/^Kept only on this machine, in \/backups\. If its disk fails/);
  await expect(where).toHaveAttribute("data-stays-here", "true");
  await expect(section.getByRole("link", { name: "How to restore a backup" })).toHaveAttribute(
    "href",
    /\/docs\/backups\.md$/,
  );
  await section.scrollIntoViewIfNeeded();
  await expectAccessible(page);

  // A bucket, with its keys; the secret goes once and is never shown back.
  await section.getByRole("radio", { name: "A bucket" }).click();
  // The bucket's name is required before anything is sent.
  await section.getByRole("button", { name: "Save" }).click();
  await expect(section.getByLabel("Bucket name")).toBeFocused();
  expect(state.puts).toHaveLength(0);
  await section.getByLabel("Bucket name").fill("batmail-backups");
  await section.getByLabel("Storage address").fill("https://s3.example.com");
  await section.getByLabel("Access key ID").fill("AKIAEXAMPLE");
  await section.getByLabel("Secret access key").fill("secret-key-that-stays-private");
  await section.getByLabel("Backups to keep").fill("14");
  await section.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Backup settings saved")).toBeVisible();
  expect(state.puts.at(-1)).toMatchObject({
    destination: "BUCKET",
    bucketName: "batmail-backups",
    bucketEndpoint: "https://s3.example.com",
    bucketSecretAccessKey: "secret-key-that-stays-private",
    keepCount: 14,
  });
  await expect(section.getByLabel("Secret access key")).toHaveValue("");
  await expect(section.getByText("Stored. Type a new one to replace it.")).toBeVisible();
  await expect(where).toHaveText("Kept in the bucket batmail-backups, away from this machine.");
  await expect(where).toHaveAttribute("data-stays-here", "false");
  await expectAccessible(page);

  await section.getByRole("button", { name: "Back up now" }).click();
  await expect(page.getByText("Backing up now. This page shows the result when it's done.")).toBeVisible();
  await expect(section.getByText("Backing up…")).toBeVisible();
  await expect(section.getByRole("button", { name: "Back up now" })).toBeDisabled();
  expect(state.runs).toBe(1);
});

test("Backups in the install's own storage still count as this machine", async ({ page }) => {
  state.backups = { ...state.backups, destination: "BUCKET", bucketName: "batmail-backups", bucketEndpoint: null };
  await openSettings(page);
  const where = page.getByRole("region", { name: "Backups" }).getByTestId("backups-where");
  await expect(where).toHaveText(/^Kept only on this machine, in the bucket batmail-backups of the storage beside Batmail\./);
  await expect(where).toHaveAttribute("data-stays-here", "true");
});

test("Settings#backups lands on Backups", async ({ page }) => {
  await page.goto("/admin/settings#backups");
  // The settings page gives each section its anchor; the section sits inside it.
  await expect(page.locator("#backups").getByTestId("settings-backups")).toBeVisible();
  await expect(page.locator("[id=backups]")).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Backups" })).toBeInViewport({ timeout: 45_000 });
});

test("Backups says why the last one failed, in plain words", async ({ page }) => {
  state.backups = {
    ...state.backups,
    last: { ...(state.backups.last as object), result: "FAILED", errorCode: "DESTINATION_FULL", bytes: null, fileName: null },
  };
  await openSettings(page);
  const section = page.getByRole("region", { name: "Backups" });
  await expect(section.getByText(/failed: the disk is full\./)).toBeVisible();
});

test("Updates shows a newer release with its notes, or that looking is off", async ({ page }) => {
  await openSettings(page);
  const section = page.getByRole("region", { name: "Updates" });
  await expect(section.getByText("You run version 1.0.0.")).toBeVisible();
  await expect(section.getByText("Version 1.1.0 is out.")).toBeVisible();
  await expect(section.getByRole("link", { name: "Read what changed" })).toHaveAttribute(
    "href",
    "https://github.com/ba-tools/batmail/releases/tag/v1.1.0",
  );
  await expect(section.getByRole("link", { name: "How to update" })).toHaveAttribute("href", /\/docs\/updates\.md$/);
  await section.scrollIntoViewIfNeeded();
  await expectAccessible(page);

  state.updates = { ...state.updates, enabled: false, latest: null, newer: false };
  await openSettings(page);
  await expect(section.getByText("Looking for updates is off (UPDATE_CHECK=off in .env).")).toBeVisible();
});

test("a section that can't load says so, and the rest of Settings still works", async ({ page }) => {
  await page.unroute("**/api/operations/**");
  await page.route("**/api/operations/**", (route) => json(route, { data: [] }));
  await openSettings(page);
  await expect(page.getByText("The backup settings couldn't be loaded.")).toBeVisible();
  await expect(page.getByText("The update status couldn't be loaded.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Appearance" })).toBeVisible();
});
