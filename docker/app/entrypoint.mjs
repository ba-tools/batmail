// Entrypoint of the Batmail image: `web`, `worker`, `migrate` or `init`, and
// the owner's commands `backup`, `restore` and `vault-key`.
//
// The same .env serves the checkout (`npm run dev`) and the Compose services.
// In .env the database and storage are reached on 127.0.0.1 through their
// published ports; inside a container loopback is the container itself, so a
// loopback address can only mean the Compose service. Exactly those are
// pointed at the service on the project network. Anything else (R2 or S3
// storage, an outside database) is used as written.
//
// The image starts as root: it gives its own user the backups folder, then
// runs the command as that user (app-user.mjs). Started with --user, it runs
// as that user and changes nothing.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants } from "node:os";
import { APP_USER, becomeUser, handOverBackupFolder, initTarget, initUser } from "./app-user.mjs";
import { containerEnvironment } from "./container-environment.mjs";

const commands = {
  web: ["scripts/start-web.mjs", "--hostname", "0.0.0.0", "--port", process.env.PORT ?? "3000"],
  worker: ["--import", "tsx", "src/worker/main.ts"],
  migrate: ["--import", "tsx", "scripts/migrate-deploy.ts"],
  // Sets up an install in an empty folder (compose.yaml, .env and what they
  // need), asking its questions when run with -it:
  //   docker run --rm -it -v "$PWD:/install" <image> init
  // or writes one env file: init --env-file /work/.env
  init: ["--import", "tsx", "scripts/init.ts"],
  //   docker compose run --rm migrate backup --out /backups/<name>.backup
  backup: ["--import", "tsx", "scripts/backup.ts"],
  //   docker compose stop web worker
  //   docker compose run --rm migrate restore /backups/<name>.backup
  restore: ["--import", "tsx", "scripts/restore.ts"],
  "vault-key": ["--import", "tsx", "scripts/vault-key.ts"],
};

// After the "--" the image's ENTRYPOINT ends with.
const given = process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2);
const role = given[0] ?? "web";
const args = commands[role];
if (!args) {
  console.error(`Unknown command "${role}": use web, worker, migrate, init, backup, restore or vault-key`);
  process.exit(64);
}

const { environment, rewritten } = role === "init" ? { environment: process.env, rewritten: [] } : containerEnvironment(process.env);
if (rewritten.length > 0) {
  console.log(`container_endpoints=${rewritten.join(",")}`);
}

const extra = given.slice(1);
// init with nothing said about where: the mounted install folder.
if (role === "init" && !extra.includes("--env-file") && !extra.includes("--install-dir") && existsSync("/install")) {
  extra.unshift("--install-dir", "/install");
}

if (process.getuid?.() === 0) {
  if (role === "init") {
    // Files belong to the folder's owner, as with --user.
    const owner = initUser(initTarget(extra));
    if (owner) becomeUser(owner, environment);
  } else {
    const folder = environment.BACKUP_DIR;
    const { changed, failed } = handOverBackupFolder(folder);
    if (changed.length > 0) console.log(`backups_folder=handed_to_app_user files=${changed.length}`);
    if (failed.length > 0) {
      console.error(
        `backups_folder=not_writable code=${failed[0].code}: backups can't be written to ${folder}. ` +
          `Give user id ${APP_USER.uid} write access to the backups folder (sudo chown ${APP_USER.uid} backups).`,
      );
    }
    becomeUser(APP_USER, environment);
  }
}

// Node takes --env-file as its own option anywhere before a "--"; the
// scripts drop this one.
const child = spawn(process.execPath, [...args, "--", ...extra], { env: environment, stdio: "inherit" });
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code, signal) => {
  process.exit(code ?? 128 + (constants.signals[signal] ?? 1));
});
