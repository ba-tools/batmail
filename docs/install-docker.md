# Install with Docker

Batmail runs as one Docker Compose project: Postgres, S3-compatible storage (SeaweedFS), a
one-off `migrate` step, the web app and the worker, plus ClamAV and a Cloudflare tunnel if you
want them. You need Docker with Compose v2 on Linux, macOS or Windows (WSL), and 1 GB of memory.
ClamAV, if you turn it on, needs about 3 GB more.

Installing without Docker is also possible: see [install-without-docker.md](install-without-docker.md).

## Install

In an empty folder:

```bash
mkdir batmail && cd batmail
docker run --rm -it --user "$(id -u):$(id -g)" -v "$PWD:/install" ghcr.io/ba-tools/batmail:0.4.1 init
docker compose up -d --wait
```

The first command asks three questions, then writes `compose.yaml`, `.env` and the two small
files they mount into the folder, and prints the address and the access key. The second starts
Batmail. Nothing is built: the image is published for Intel and ARM machines (`amd64` and
`arm64`). `--user` makes the files yours; without it they belong to the folder's owner.

`.env` pins the release you run in `BATMAIL_VERSION`; updating means changing it (see
[updates.md](updates.md)). Batmail and its services run in 1 GB of memory.

Each image carries a record of how GitHub built it from this repository. To check one:

```bash
gh attestation verify oci://ghcr.io/ba-tools/batmail:0.4.1 --owner ba-tools
```

### From a checkout

A checkout of the code works the same way and runs the same published image:

```bash
git clone https://github.com/ba-tools/batmail.git
cd batmail
docker run --rm -it --user "$(id -u):$(id -g)" -v "$PWD:/work" ghcr.io/ba-tools/batmail:0.4.1 init --env-file /work/.env
docker compose up -d --wait
```

With Node 24 on the machine, `npm ci && npm run init` does the same as the `docker run` line.

To build the image from the checkout instead of pulling it, add this line to `.env`, then start
with `docker compose up -d --build --wait`:

```bash
COMPOSE_FILE=compose.yaml:compose.build.yaml
```

Building needs more memory than running Batmail does, for a few minutes.

## What init asks

1. **The app's address**, such as `https://mail.example.com`. The default is
   `http://localhost:3000`. The address can stay private (your network or a tailnet); installing
   Batmail as an app on a phone needs https.
2. **How mail providers reach the install.** The Cloudflare relay calls a public https address
   when mail arrives; Resend and Amazon SES need none. See [public-address.md](public-address.md).
   - a Cloudflare Tunnel: you paste the tunnel's token and give the webhook hostname;
   - your own reverse proxy: you give the webhook hostname;
   - not needed: no domain receives through Cloudflare.
3. **Whether to scan attachments with ClamAV.** It needs about 3 GB of memory and downloads its
   virus database on first start (a few minutes).

Then it fills every secret (the access key, the vault key, the backup key, the database and
storage passwords, the Web Push keys), writes `.env` readable only by you, and prints the address
and the access key. **The access key is shown once.** It stays in `.env` as `ACCESS_KEY`.

Keep a copy of `VAULT_MASTER_KEY` and `BACKUP_ENCRYPTION_KEY` somewhere safe, off this machine.
The first opens the provider keys stored in the database; the second opens backups. Losing
either can't be undone.

Running `init` again changes nothing that is set, and never makes a secret again unless you ask:
`init --replace ACCESS_KEY` makes a new access key (every browser is signed out). It also lets
you change your answers, for example `init --public-address proxy --webhook-url
https://hooks.example.com`.

### Without questions

For scripts, every answer can be a flag, and `--yes` asks nothing:

```bash
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/install" ghcr.io/ba-tools/batmail:0.4.1 init --yes \
  --app-url https://mail.example.com \
  --public-address tunnel --webhook-url https://hooks.example.com \
  --tunnel-token-file /install/tunnel-token.txt \
  --clamav
```

`init --help` lists them all: `--app-url`, `--public-address tunnel|proxy|none`,
`--webhook-url`, `--tunnel-token` or `--tunnel-token-file`, `--clamav` or `--no-clamav`, and
`--web-port`, `--db-port` and `--s3-port` (first run only), and `--release` for the release to
pin. `INIT_APP_URL`,
`INIT_PUBLIC_ADDRESS`, `INIT_WEBHOOK_URL`, `INIT_TUNNEL_TOKEN` and `INIT_CLAMAV` do the same as
settings.

## What runs

- `postgres` and `s3` keep their data in the named volumes `postgres-data` and `s3-data`.
  `docker compose down` keeps them; `docker compose down -v` deletes all your mail.
- `migrate` runs before the app on every start: it backs up the database when migrations are
  waiting, applies them, and exits. `web` and `worker` start only after it succeeded.
- `web` serves the app on `127.0.0.1:3000`. `worker` does all provider, storage and scanning work.
- `clamav` and `cloudflared` run when `COMPOSE_PROFILES` in `.env` names them (`clamav`,
  `tunnel`).

Every published port is bound to `127.0.0.1`: only this machine reaches them. To let a reverse
proxy on another machine reach the app, set `BATMAIL_WEB_BIND=0.0.0.0`; Postgres and storage
stay local. Ports are `BATMAIL_WEB_PORT` (3000), `BATMAIL_DB_PORT` (5432) and `BATMAIL_S3_PORT`
(8333); set them before the first `init`, which writes the connection settings from them.

Backups go to `./backups` beside `compose.yaml` (`BATMAIL_BACKUP_DIR` changes it). The app runs as
user id 1000 in its container, and each container gives that user the folder when it starts, so
the backup files belong to id 1000. On Linux, if your own id is different, read them with `sudo`.

## First steps

Open the address and sign in with the access key. The setup guide walks you through adding
your domain, connecting its providers and creating your first mailbox.

Useful commands, from the install's folder:

```bash
docker compose ps                     # what runs, and whether it is healthy
docker compose logs -f worker         # follow the worker's log
docker compose up -d --wait           # after changing .env: recreates what uses it
docker compose run --rm migrate backup --out /backups/manual.backup
```

Every setting is described in [configuration.md](configuration.md).
