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

**[Try the demo](https://batmail.vercel.app)**: the real app with made-up mail, in your browser.
Nothing you do there leaves it.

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
  lists the DNS records, can add them for you on Cloudflare, DMARC included, and checks them.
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

- A computer or server with [Docker](https://docs.docker.com/get-docker/) and 1 GB of memory, on
  an Intel or ARM processor.
- A domain you own.
- An account with one mail provider:

| Provider | Receives | Sends | State |
| --- | --- | --- | --- |
| [Resend](https://resend.com) | Yes | Yes | Ready, and the simplest to start with |
| Cloudflare | Yes | Yes | Beta |
| Amazon SES | Yes, in some regions | Yes | Beta |

Beta means it is complete and covered by automated tests, but hasn't been proven with real mail
yet. [Domains and providers](docs/domains-and-providers.md) has the permissions each key needs.

### What it costs

Batmail is free and sets no limits of its own. You pay for the machine it runs on, and your
provider's prices apply:

- **Resend:** the free plan covers 3 domains and 3,000 emails a month, at most 100 a day. Mail you
  receive counts as well as mail you send. Pro is $20 a month for 10 domains and 50,000 emails,
  and each further 100 domains are $20 a month. [Resend's prices](https://resend.com/pricing),
  checked 21 December 2026.
- **Cloudflare:** receiving is included in the free plan. Sending to any address needs the Workers
  Paid plan, with 3,000 emails a month included, then $0.35 per 1,000.
  [Cloudflare's prices](https://developers.cloudflare.com/email-service/platform/pricing/).
- **Amazon SES:** $0.10 per 1,000 emails sent and per 1,000 received, with small extra charges for
  attachments and long incoming mail. [Amazon's prices](https://aws.amazon.com/ses/pricing/).

### Known limits

- **Through Resend or Amazon SES, new mail and delivery updates can take up to a minute to
  appear.** Batmail checks for them every minute, which is why it needs no public address.
  Cloudflare announces mail the moment it arrives, and needs a
  [public address](docs/public-address.md) for that.
- **Backups stay on the machine that runs Batmail** until you choose a bucket on another service.
  If that machine's disk fails, backups kept on it go with it, so add a bucket: the setup's last
  step and **Settings → Backups** both offer it. See [Backups and restore](docs/backups.md).

## Install

In an empty folder:

```bash
docker run --rm -it --user "$(id -u):$(id -g)" -v "$PWD:/install" ghcr.io/ba-tools/batmail:0.4.1 init
docker compose up -d --wait
```

The first command asks three questions, writes `compose.yaml` and `.env` into the folder, and
prints the address and your **access key**. The second starts Batmail from the ready-made image;
nothing is built. Open the address, sign in with the key, and the setup takes you from there.

Keep a copy of `VAULT_MASTER_KEY` and `BACKUP_ENCRYPTION_KEY` from the `.env` file somewhere safe,
off this machine. They open your stored provider keys and your backups, and nobody can recover
them for you.

**To update:** set `BATMAIL_VERSION` in `.env` to the new release, then `docker compose pull` and
`docker compose up -d --wait`. Installed 0.2.0 or earlier from a checkout? See
[moving to the published image](docs/updates.md#moving-from-a-build-to-the-published-image-020-and-earlier).
To build the image yourself, see [Install with Docker](docs/install-docker.md#from-a-checkout).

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
