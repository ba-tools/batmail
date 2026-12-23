# Configuration

Every setting lives in one `.env` file beside `compose.yaml` (or in the checkout). The Docker
install and the install without Docker read the same settings. `init` writes the file with every
secret filled; [`.env.example`](../.env.example) is the template, with a comment on each line.

After changing `.env`: in a Docker install run `docker compose up -d --wait` (it recreates what
uses the file); without Docker, restart the web app and the worker.

Provider keys (Resend, Cloudflare, Amazon SES) are not settings: you add them in the app, and they
are kept encrypted in the vault.

## Addresses

| Setting | What it is |
| --- | --- |
| `APP_URL` | Where you open the app, such as `https://mail.example.com`. Cookies are Secure when it is https. `init` sets `http://localhost:<web port>` unless you give one. |
| `WEBHOOK_BASE_URL` | The public https hostname providers call, such as `https://hooks.example.com`; its own hostname, no path. Needed only to receive through Cloudflare. See [public-address.md](public-address.md). |
| `TRUSTED_PROXIES` | How many reverse proxies stand in front of the app: `0` (default), `1` for a Cloudflare Tunnel or one proxy, `2` for a proxy behind Cloudflare. Used to tell visitors apart for the sign-in limit. |

## Sign-in

| Setting | What it is |
| --- | --- |
| `ACCESS_KEY` | The one secret that signs you in; at least 24 characters. Changing it signs out every browser. `init --replace ACCESS_KEY` makes a new one. |
| `INSTALL_ID` | A random id for this install. It marks mail the install forwards, so a forwarding loop is caught. Never change it. |

## Docker Compose

| Setting | What it is |
| --- | --- |
| `COMPOSE_PROFILES` | Optional services to run: `clamav`, `tunnel`, or `clamav,tunnel`. `init` sets it from your answers. |
| `BATMAIL_VERSION` | The release to run, such as `0.4.0`. `init` sets it. Change it to update; see [updates.md](updates.md). |
| `BATMAIL_IMAGE` | Where the image comes from. Empty means `ghcr.io/ba-tools/batmail`. |
| `COMPOSE_FILE` | Empty runs the published image. `compose.yaml:compose.build.yaml` builds it from a checkout instead. |
| `BATMAIL_WEB_PORT` | The app's port on this machine. Default 3000. |
| `BATMAIL_WEB_BIND` | Where the app's port listens. Default `127.0.0.1` (this machine only); `0.0.0.0` lets a proxy on another machine reach it. Without Docker, `npm start` listens here too. |
| `BATMAIL_DB_PORT` | Postgres's port on this machine (127.0.0.1 only). Default 5432. |
| `BATMAIL_S3_PORT` | Storage's port on this machine (127.0.0.1 only). Default 8333. |
| `BATMAIL_BACKUP_DIR` | The folder on this machine mounted as `/backups` for `migrate` and the worker. Default `./backups`. |
| `CLOUDFLARED_TOKEN_FILE` | The file holding the tunnel's token, readable only by you. Default `./.cloudflared-token`. |

Set the ports before the first `init`: it writes the database and storage addresses from them.

## Database

| Setting | What it is |
| --- | --- |
| `POSTGRES_PASSWORD` | The `postgres` login's password in the Docker install. Set once, before the first start: the database keeps the passwords it started with. |
| `BATMAIL_WEB_DB_PASSWORD`, `BATMAIL_WORKER_DB_PASSWORD` | The app's two logins' passwords, also set once. |
| `DATABASE_URL` | The web app's connection, as `batmail_web`. |
| `WORKER_DATABASE_URL` | The worker's connection, as `batmail_worker`, which may do less. |
| `MIGRATION_DATABASE_URL` | The owner's connection, for `migrate`, backups and restores. Restore needs a superuser. Without Docker, set it before `init` to your own server and database. |
| `BACKUP_DATABASE_URL` | The connection daily backups read with. Empty uses `MIGRATION_DATABASE_URL`. It must read every table. |

Inside a container, a `127.0.0.1` database or storage address means the Compose service, so the
same file works for the containers and for commands run from a checkout.

## Mail storage

| Setting | What it is |
| --- | --- |
| `S3_ENDPOINT` | The S3 address: the bundled SeaweedFS (`http://127.0.0.1:8333`), or another service such as `https://<account>.r2.cloudflarestorage.com`. |
| `S3_REGION` | Its region. Default `us-east-1`; R2 uses `auto`. |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Its keys. `init` makes them for the bundled storage. |
| `S3_BUCKET_BODIES`, `S3_BUCKET_ATTACHMENTS` | The two buckets: raw messages and bodies, and attachments. Defaults `email-bodies` and `email-attachments`. A restore needs the same names. |

## Keys to keep safe

| Setting | What it is |
| --- | --- |
| `VAULT_MASTER_KEY` | The vault's keyring, `<version>:<base64 32-byte key>`, comma-separated. It opens every stored provider key. Rotate it with `npm run vault:key` ([backups.md](backups.md#rotating-the-vault-key)). |
| `VAULT_MASTER_KEY_FILE` | Instead of the above: a file holding the keyring, such as a Docker secret. |
| `BACKUP_ENCRYPTION_KEY` | Encrypts backups, 32 bytes in base64. A backup can't be opened without it. |

Keep a copy of both keys off the machine. Losing either can't be undone.

## Backups

| Setting | What it is |
| --- | --- |
| `BACKUP_DIR` | Where daily backups go by default, and the backups `migrate` writes (in `before-migrations/`). Empty means `./backups`. Compose sets it to `/backups` inside the containers. |

The rest (folder or bucket, how many to keep) is set in **Settings → Backups**. See
[backups.md](backups.md).

## Attachment scanning

| Setting | What it is |
| --- | --- |
| `CLAMAV_HOST` | clamd's address. `init` sets `127.0.0.1` when you choose scanning; inside Compose that means the `clamav` service. Empty runs without a scanner: files are stored as unscanned, and risky ones still ask before opening. |
| `CLAMAV_PORT` | clamd's port. Default 3310. |

## Notifications

| Setting | What it is |
| --- | --- |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | The Web Push key pair. `init` makes it. Replacing it (`init --replace VAPID_KEYS`) means turning notifications on again on every device. |
| `VAPID_SUBJECT` | A contact for push services: `APP_URL` when that is https, otherwise `mailto:` an address of yours. Push stays off until it is set. |

## Worker

| Setting | What it is |
| --- | --- |
| `WORKER_HOST`, `WORKER_PORT` | Where the worker's health check listens; keep it on loopback. Default `127.0.0.1:3098`. |
| `WORKER_POLL_INTERVAL_MS` | How often it looks for work. Default 1000. |
| `WORKER_LEASE_MS` | How long a job is held before another worker may take it over. Default 60000. |
| `WORKER_CONCURRENCY` | Jobs at once, 1 to 16. Default 2. |
| `WORKER_RECONCILIATION_INTERVAL_MS` | How often maintenance runs (storage checks, the daily backup and update check are queued from it). Default 900000 (15 minutes). |
| `WORKER_NOTICE_QUEUE_INTERVAL_MS` | How often it fetches new mail from Resend and reads Amazon SES queues. Default 60000. |
| `WORKER_ID` | A fixed name for this worker in job leases. Default: host and process. |

## Optional

| Setting | What it is |
| --- | --- |
| `UPDATE_CHECK` | `on` (default) or `off`: the daily look for a newer release ([updates.md](updates.md)). |
| `SENTRY_DSN` | Send error reports to Sentry. Empty sends none. Reports are scrubbed of mail and personal data. |
| `CF_TOKEN`, `CF_ACCOUNT_ID` | Cloudflare DNS automation from the environment, both or neither. Most installs add the token in the guided setup instead. |

## Development only

| Setting | What it is |
| --- | --- |
| `DEV_ALLOWED_ORIGINS` | Hosts other than localhost that may load the development server, comma-separated. |
| `BATMAIL_DEV_ASSET_REVISION` | Gives each development server its own asset path, for a development server behind a tunnel. |
