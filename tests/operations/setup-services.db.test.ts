// Installing without Docker: `npm run setup` makes the database and the two
// logins, and running it again changes nothing but the passwords .env holds.
import { afterAll, describe, expect, it } from "vitest";
import { setupDatabase } from "../../scripts/setup-services";
import { dropDatabase, rows } from "./support/install-fixture";

const NAME = "batmail_setup_drill";
const server = new URL(process.env.MIGRATION_DATABASE_URL!);
const owner = new URL(server);
owner.pathname = `/${NAME}`;
const environment = {
  MIGRATION_DATABASE_URL: owner.toString(),
  // The suites' own passwords: the logins are shared by the whole server.
  DATABASE_URL: process.env.WEB_LOGIN_DATABASE_URL,
  WORKER_DATABASE_URL: process.env.WORKER_DATABASE_URL,
};

afterAll(() => dropDatabase(NAME));

describe("npm run setup", () => {
  it("makes the database once and keeps the logins least-privileged", async () => {
    const lines: string[] = [];
    await setupDatabase(environment, (line) => lines.push(line));
    expect(lines).toContain(`database_created=${NAME}`);
    await setupDatabase(environment, (line) => lines.push(line));
    expect(lines).toContain(`database_exists=${NAME}`);
    expect(lines.filter((line) => line.startsWith("login_"))).toHaveLength(4);

    const logins = await rows<{ rolname: string; rolsuper: boolean; rolinherit: boolean; rolcreaterole: boolean }>(
      owner.toString(),
      "SELECT rolname, rolsuper, rolinherit, rolcreaterole FROM pg_roles WHERE rolname LIKE 'batmail_%' ORDER BY rolname",
    );
    expect(logins).toEqual([
      { rolname: "batmail_web", rolsuper: false, rolinherit: false, rolcreaterole: false },
      { rolname: "batmail_worker", rolsuper: false, rolinherit: false, rolcreaterole: false },
    ]);
    // The web login still signs in with its password from .env.
    const web = new URL(process.env.WEB_LOGIN_DATABASE_URL!);
    web.pathname = `/${NAME}`;
    expect(await rows(web.toString(), "SELECT 1 AS ok")).toEqual([{ ok: 1 }]);
  });

  it("refuses an address with another login", async () => {
    const wrong = new URL(process.env.WEB_LOGIN_DATABASE_URL!);
    wrong.username = "someone_else";
    await expect(setupDatabase({ ...environment, DATABASE_URL: wrong.toString() }, () => {})).rejects.toThrow(
      /must connect as batmail_web/,
    );
  });
});
