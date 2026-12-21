# Updates and going back

Batmail never updates itself. Once a day the worker looks at the project's release list on
GitHub, and **Settings → Updates** shows when a newer release is out, with a link to what
changed. Set `UPDATE_CHECK=off` in `.env` to stop it looking; nothing else is sent anywhere.

Read the release notes before updating. Each release lists its **Migrations** (the database
changes, if any), anything you must do (**Action needed**) and security fixes.

## Updating a Docker install

In the install's folder, set `BATMAIL_VERSION` in `.env` to the new release, for example
`BATMAIL_VERSION=0.3.1`, then:

```bash
docker compose pull
docker compose up -d --wait
```

An install made from a checkout updates the same way; run `git pull` first, so `compose.yaml`
is the new release's.

`migrate` runs first. With migrations waiting, it writes a backup of the database to
`backups/before-migrations/`, then applies them; `web` and `worker` start on the new version
only after it succeeded. If the backup or a migration fails, the old containers' data is left as
it was: `docker compose logs migrate` says why.

You can skip releases: going from 1.2.0 straight to 1.5.0 applies every migration in between. If
a release ever needs a stop at an earlier version first, `migrate` refuses and names it; update
to that version, start it once, then go on.

## Moving from a build to the published image (0.2.0 and earlier)

Until 0.3.0, a Docker install built its image from the checkout. From 0.3.0 it runs the published
image. To move, in the checkout, run `git pull`, then set the empty `BATMAIL_VERSION=` line in
`.env` to the newest release, such as `BATMAIL_VERSION=0.3.1`, and start:

```bash
docker compose pull
docker compose up -d --wait
```

Your mail, settings, keys, backups and signed-in browsers stay as they are. Without
`BATMAIL_VERSION`, Compose stops and says to set it.

## Building the image yourself

To keep building from the checkout instead, add `COMPOSE_FILE=compose.yaml:compose.build.yaml` to
`.env` (`BATMAIL_VERSION` must still be set, though the build doesn't use it). Then update with:

```bash
git pull
docker compose up -d --build --wait
```

## Updating without Docker

```bash
git pull
npm ci
npm run build
# stop the web app and the worker
npm run migrate
# start them again
```

## Going back

Migrations only go forward: an older version can't run on a database a newer one migrated. The
backup `migrate` wrote before migrating holds the database as the old version left it. To go
back to it, in a Docker install:

1. Check the backup is there: `ls backups/before-migrations/`.
2. Stop the app and remove the database (the mail files stay in storage):

   ```bash
   docker compose stop web worker
   docker compose rm -sf postgres
   docker volume rm batmail_postgres-data
   ```

   The volume's name starts with the Compose project's name (`docker volume ls` lists it).
3. Set `BATMAIL_VERSION` in `.env` back to the version you had, for example
   `BATMAIL_VERSION=1.4.2` (in a checkout, also `git checkout v1.4.2`). Then start it on the empty
   database and stop the app again:

   ```bash
   docker compose up -d --wait
   docker compose stop web worker
   ```

4. Restore the backup and start the app:

   ```bash
   docker compose run --rm migrate restore \
     /backups/before-migrations/batmail-before-migrations-1.4.2-20261210T030000Z.backup
   docker compose start web worker
   ```

Without Docker it is the same: drop and recreate the database (`npm run setup` makes it again),
run `npm run migrate` on the old version, then `npm run restore -- <file>`.

Anything that happened between the update and going back (mail received, sent, moved or
deleted) is not in that backup. Files of mail received meanwhile stay in storage unused;
`npm run reconcile:storage` reports them. A full backup from **Settings → Backups** just before
updating gives you the same point to go back to, mail files included.
