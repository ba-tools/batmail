# Install without Docker

Batmail runs without Docker on Linux and macOS (on Windows, use Docker or WSL). It is the same
app with the same settings as the Docker install; you provide the services yourself:

- **Node 24** (the current LTS) and npm;
- **Postgres 17** (16 works too), on this machine or another;
- **S3-compatible storage**: the SeaweedFS binary, or a bucket service such as Cloudflare R2 or
  Amazon S3;
- **clamd** (optional), for scanning attachments.

## 1. Get the code and the settings

```bash
git clone https://github.com/ba-tools/batmail.git
cd batmail
npm ci
cp .env.example .env
```

Before `init`, put into `.env` what only you know:

- `MIGRATION_DATABASE_URL`: a Postgres login that may create a database and roles, and the
  database Batmail should use, for example
  `postgresql://postgres:<password>@127.0.0.1:5432/batmail`. On a fresh server this is the
  `postgres` login. Restoring a backup needs a superuser; everyday migrations don't.
- For storage other than SeaweedFS on this machine: `S3_ENDPOINT`, `S3_REGION`,
  `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` (and the bucket names, if not `email-bodies` and
  `email-attachments`).
- `BATMAIL_WEB_PORT` and `BATMAIL_WEB_BIND` if the app should not listen on `127.0.0.1:3000`.

Then:

```bash
npm run init
```

`init` asks its three questions (the app's address, how providers reach the install, ClamAV;
see [install-docker.md](install-docker.md#what-init-asks)), fills every other secret, and puts the
app's two database logins, `batmail_web` and `batmail_worker`, on the same server and database as
`MIGRATION_DATABASE_URL`. With ClamAV it sets `CLAMAV_HOST=127.0.0.1`: clamd on this machine,
port 3310.

## 2. Storage with SeaweedFS

Skip this with R2 or S3. Download the release for your system from
https://github.com/seaweedfs/seaweedfs/releases and give it the keys `init` wrote:

```bash
key_id=$(grep '^S3_ACCESS_KEY_ID=' .env | cut -d= -f2-)
secret=$(grep '^S3_SECRET_ACCESS_KEY=' .env | cut -d= -f2-)
mkdir -p /var/lib/seaweedfs
printf '{"identities":[{"name":"batmail","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Admin","Read","Write","List","Tagging"]}]}' \
  "$key_id" "$secret" > /etc/seaweedfs-s3.json
chmod 600 /etc/seaweedfs-s3.json
weed server -ip=127.0.0.1 -dir=/var/lib/seaweedfs -s3 -s3.port=8333 \
  -s3.config=/etc/seaweedfs-s3.json -master.volumeSizeLimitMB=1024 -volume.max=100
```

(The systemd unit below runs it for good.)

## 3. Database, logins and buckets

```bash
npm run setup
```

It makes, if they are missing, the database named in `MIGRATION_DATABASE_URL`, the two logins
with the passwords from `.env` (it sets them again on every run, so `.env` stays the truth), and
the two mail buckets.

## 4. Build and migrate

```bash
npm run build
npm run migrate
```

Run `npm run migrate` after every update, before starting the new version: when migrations are
waiting, it first writes a backup of the database (see [backups.md](backups.md)).

## 5. Run web and worker

Two long-running processes:

```bash
npm start            # the web app, on BATMAIL_WEB_BIND:BATMAIL_WEB_PORT (127.0.0.1:3000)
npm run worker       # the worker
```

Both read `.env` from the folder they start in. Check them with:

```bash
curl -fs http://127.0.0.1:3000/api/health/live
npm run health:ready      # the web app reaches the database and storage
npm run health:worker     # the worker is running and ready
```

Open the app's address and sign in with the access key `init` printed.

## systemd units

With the checkout in `/opt/batmail`, owned by a `batmail` user:

`/etc/systemd/system/batmail-web.service`

```ini
[Unit]
Description=Batmail web app
After=network-online.target postgresql.service seaweedfs.service
Wants=network-online.target

[Service]
User=batmail
WorkingDirectory=/opt/batmail
ExecStart=/usr/bin/npm start
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/batmail-worker.service`

```ini
[Unit]
Description=Batmail worker
After=network-online.target postgresql.service seaweedfs.service
Wants=network-online.target

[Service]
User=batmail
WorkingDirectory=/opt/batmail
ExecStart=/usr/bin/npm run worker
Restart=always
RestartSec=5
Environment=NODE_ENV=production
# Gives a running job time to finish its step.
TimeoutStopSec=60

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/seaweedfs.service` (if you use SeaweedFS)

```ini
[Unit]
Description=SeaweedFS for Batmail
After=network-online.target

[Service]
User=batmail
ExecStart=/usr/local/bin/weed server -ip=127.0.0.1 -dir=/var/lib/seaweedfs -s3 -s3.port=8333 -s3.config=/etc/seaweedfs-s3.json -master.volumeSizeLimitMB=1024 -volume.max=100
Restart=always

[Install]
WantedBy=multi-user.target
```

Then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now seaweedfs batmail-web batmail-worker
journalctl -u batmail-worker -f
```

On macOS, a launchd agent per process does the same job.

## Updating

```bash
git pull
npm ci
npm run build
sudo systemctl stop batmail-web batmail-worker
npm run migrate
sudo systemctl start batmail-web batmail-worker
```

More in [updates.md](updates.md), including how to go back.

## In front of the app

The web app speaks plain http. Put a reverse proxy with https in front of it (Caddy does it in a
few lines, see [public-address.md](public-address.md)) and set `TRUSTED_PROXIES=1`, so the
sign-in limit counts attempts per visitor rather than per proxy.
