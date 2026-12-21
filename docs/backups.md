# Backups and restore

**Keep your backups away from the machine that runs Batmail.** Out of the box, daily backups go to
the install's `backups` folder, on the same disk as your mail: if that disk fails, the backups go
with it. Choose a bucket on another S3-compatible service, such as Amazon S3 or Cloudflare R2, in
**Settings → Backups** or in the setup's last step. Both say where backups are kept now.

A Batmail backup is one encrypted file holding the database (your mail, addresses, settings and
the provider keys, still encrypted with the vault key) and every stored mail file the database
refers to: raw messages, bodies and attachments. Signed-in browsers are left out: after a
restore you sign in again.

Two keys from `.env` are needed to use a backup, so keep both somewhere safe, off the machine:

- `BACKUP_ENCRYPTION_KEY` opens the file. Without it, nobody can read the backup, you included.
- `VAULT_MASTER_KEY` opens the provider keys inside it. The install you restore into must have
  the same one (see [Rotating the vault key](#rotating-the-vault-key)).

There are three kinds of backup.

## Daily backups

The worker writes a full backup once a day, on by default, to the `backups` folder of the
install. **Settings → Backups** sets:

- whether they run;
- where they go: a folder on the machine that runs the worker, or a bucket (any S3-compatible
  service, such as Cloudflare R2, Amazon S3 or your own; leave its address and keys empty to use
  the install's own storage);
- how many to keep (7 by default). After each new backup the oldest beyond that number are
  removed. Only files named `batmail-scheduled-<time>.backup` are counted or removed: anything else
  in the folder or bucket is left alone.

It shows the last result (when, how big, the file name, or why it failed in plain words), and
**Back up now** runs one at once.

A bucket's secret key is kept in the vault like every provider key, and never shown again.

In a Docker install the folder is `/backups` inside the containers, which is the `backups`
folder beside `compose.yaml` (`BATMAIL_BACKUP_DIR` changes it). Another folder chosen in Settings
must be mounted into the `worker` service too. Copy backups off the machine now and then, or use
a bucket elsewhere: a backup on the same disk doesn't survive that disk.

The backup reads the database with `BACKUP_DATABASE_URL`, or `MIGRATION_DATABASE_URL` when that is
empty: the worker's own login can't read everything, by design.

## Before migrations

When an update brings migrations, `migrate` first writes a backup of the database alone (mail
files are only ever added or removed, never changed, so they don't need one) to
`backups/before-migrations/`. The file name carries the version that was installed, for example
`batmail-before-migrations-1.4.2-20261210T030000Z.backup`. The newest three are kept.

**If that backup fails, `migrate` stops and changes nothing**; the app doesn't start on the new
version. Fix the cause it names (a full disk, a folder it can't write, a missing
`BACKUP_ENCRYPTION_KEY`) and start again.

Going back to the previous version with this backup is described in
[updates.md](updates.md#going-back).

## By hand

With Node on the machine and the stack running:

```bash
npm run backup -- --out /srv/backups/batmail-20261210.backup
```

With Docker alone:

```bash
docker compose run --rm migrate backup --out /backups/batmail-20261210.backup
```

A backup can run while the app is in use: it reads everything from one consistent snapshot. If
mail is deleted for good while it runs, it fails and keeps nothing; run it again.

## Restore

A restore goes into an install at the **same version** (the same migrations) with the same
storage bucket names, with its web app and worker **stopped**. It refuses an install that
already holds mail unless you add `--replace`.

Docker install:

```bash
docker compose stop web worker
docker compose run --rm migrate restore /backups/batmail-20261210.backup            # an empty install
docker compose run --rm migrate restore /backups/batmail-20261210.backup --replace  # over what is there
docker compose start web worker
```

With Node on the machine, or in an install without Docker, `npm run restore -- <file> [--replace]`, with the
web app and worker stopped.

What it does:

1. It reads and checks the whole file first. A file that was changed, cut off, or made with
   another `BACKUP_ENCRYPTION_KEY` is refused, and nothing changes.
2. It adds the stored files. A file already there with the same contents is kept; a different
   file under the same name stops the restore.
3. It loads the database in one transaction that checks itself before it commits. If anything
   fails, the database stays as it was and the files it added are removed.

The restore runs with `MIGRATION_DATABASE_URL`, which must be a superuser (the `postgres` login
in a Docker install).

Two things to know:

- **A restore brings back what was deleted after the backup was made**: mail deleted for good,
  domains archived or deleted since, and their addresses.
- **A restored copy holds the same provider keys.** While the original install runs, never start
  the copy's worker: it would read the same SES queues and Cloudflare drop boxes and take mail
  away from the original.

### Moving to a new machine

1. On the new machine, install the same version with `init`, then copy `VAULT_MASTER_KEY` and
   `BACKUP_ENCRYPTION_KEY` from the old `.env` into the new one, replacing what `init` made.
2. `docker compose up -d --wait`, then `docker compose stop web worker`.
3. Restore the newest backup, then `docker compose start web worker`.
4. Stop the old install for good before the new worker starts.

### A restore drill

Try a restore now and then, into a separate Compose project so the real one isn't touched:

```bash
mkdir ../batmail-drill && cd ../batmail-drill
# the same release as this install (BATMAIL_VERSION in its .env)
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/install" ghcr.io/ba-tools/batmail:0.3.1 init --yes --web-port 3100 --db-port 5532 --s3-port 8433
# copy VAULT_MASTER_KEY and BACKUP_ENCRYPTION_KEY from the real .env into this one
cp ../batmail/backups/batmail-scheduled-20261210T030000Z.backup backups/
docker compose -p batmail-drill up -d --wait && docker compose -p batmail-drill stop web worker
docker compose -p batmail-drill run --rm migrate restore /backups/batmail-scheduled-20261210T030000Z.backup
docker compose -p batmail-drill start web
# sign in at http://localhost:3100 and look around, without starting the drill's worker
docker compose -p batmail-drill down -v
```

## Rotating the vault key

`VAULT_MASTER_KEY` is a keyring: `1:<key>`, then `1:<key>,2:<key>` after a rotation. The newest
version wraps new secrets; older ones stay only to open what they wrapped.

```bash
npm run vault:key -- add          # adds version 2 to .env
# restart web and worker (docker compose up -d --wait)
npm run vault:key -- rewrap       # every stored secret moves to version 2
npm run vault:key -- remove 1     # refused while anything still uses version 1
# restart again
```

With Docker alone, run `add` and `remove` with the checkout mounted, so they can edit `.env`:
`docker compose run --rm -v "$PWD:/work" migrate vault-key add --env-file /work/.env`, and `rewrap` as `docker compose run --rm migrate vault-key rewrap`.
`npm run vault:key -- status` shows which versions the keyring has and how many secrets each one
still opens.

Backups made before a rotation hold secrets wrapped with the old version: keep the old keyring
with them.
