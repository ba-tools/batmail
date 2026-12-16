<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/batmail-logo-dark.svg">
    <img src="docs/brand/batmail-logo.svg" alt="Batmail" height="56">
  </picture>
</h1>

by [BA Tools](https://batools.org/)

**One mailbox for every address on every domain you own.** Batmail is an email app you run
yourself. It sends and receives through a mail provider you already have an account with, so there
is no mail server to look after, and your mail stays in your own database.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/inbox-dark.png">
  <img src="docs/images/inbox-light.png" alt="The Batmail inbox, with a conversation open beside the list">
</picture>

This is an early version, and things can still change from one version to the next. Read the
[changelog](CHANGELOG.md) before updating.

## What it does

- **All your addresses together.** Any number of domains and addresses in one inbox, or one at a
  time.
- **Conversations.** Replies are grouped with the mail they answer. Archive, star, label and
  search them, with keyboard shortcuts if you like.
- **Guided setup.** Three steps: your domain, your provider's key, your first mailbox. Batmail
  lists the DNS records, can add them for you on Cloudflare, and checks them.
- **Writing.** Rich text, attachments, a signature for each address, and drafts that save
  themselves, offline too.
- **Routing.** Aliases, a catch-all, and rules that deliver, label, forward or refuse.
- **Safety.** Remote images are blocked until you allow them, spam is scored on your own
  machine, risky files come with a warning, and ClamAV can scan attachments.
- **On every device.** Install it as an app on phones, tablets and computers, with notifications
  for new mail.
- **Backups.** An encrypted backup every day, and one before every database change.

<p>
  <img src="docs/images/phone-inbox.png" alt="The inbox on a phone" width="260">
  <img src="docs/images/phone-conversation.png" alt="A conversation on a phone" width="260">
</p>

## What you need

- A computer or server with [Docker](https://docs.docker.com/get-docker/) and Git. Batmail uses
  about 700 MB of memory; building it needs more for a few minutes.
- A domain you own.
- An account with one mail provider:

| Provider | Receives | Sends | State |
| --- | --- | --- | --- |
| [Resend](https://resend.com) | Yes | Yes | Ready, and the simplest to start with |
| Cloudflare | Yes | Yes | Beta |
| Amazon SES | Yes, in some regions | Yes | Beta |

Beta means it is complete and covered by automated tests, but hasn't been proven with real mail
yet. [Domains and providers](docs/domains-and-providers.md) has the permissions each key needs.

## Install

```bash
git clone https://github.com/ba-tools/batmail.git
cd batmail
docker build -t batmail-app:local .
docker run --rm -it --user "$(id -u):$(id -g)" -v "$PWD:/work" batmail-app:local init --env-file /work/.env
docker compose up -d --wait
```

The fourth command asks three questions, then prints the address and your **access key**. Open the
address, sign in with the key, and the setup takes you from there.

Keep a copy of `VAULT_MASTER_KEY` and `BACKUP_ENCRYPTION_KEY` from the `.env` file somewhere safe,
off this machine. They open your stored provider keys and your backups, and nobody can recover
them for you.

**To update:** `git pull`, then `docker compose up -d --build --wait`.

## Guides

- [Install with Docker](docs/install-docker.md), or [without Docker](docs/install-without-docker.md)
- [Domains and providers](docs/domains-and-providers.md)
- [A public address](docs/public-address.md), needed only to receive through Cloudflare
- [Backups and restore](docs/backups.md)
- [Updates and going back](docs/updates.md)
- [Every setting](docs/configuration.md)
- [Running Batmail](docs/operations.md): signing in, checks and repairs
- [Design system](docs/design-system.md)

## Help and contributing

Found a bug or have an idea? See [CONTRIBUTING.md](CONTRIBUTING.md). Please report security
problems privately, as [SECURITY.md](SECURITY.md) describes.

Batmail is built with Next.js, Postgres, Prisma and S3-compatible storage.

## Licence

AGPL-3.0. See [LICENSE](LICENSE).
