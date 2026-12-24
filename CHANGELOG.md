# Changelog

What changed in each version, in plain words. Every version says whether it changes the database
(**Migrations**), whether you must do something (**Action needed**), and whether it fixes a
security problem (**Security fix**).

Before 1.0.0, any version may change how something works.

## 0.4.1

An update to one of the libraries that read the HTML of mail, which GitHub's security alerts
flag, and a fix for drafts whose HTML is nested very deep.

- **Migrations:** none.
- **Action needed:** no. Update as usual: set `BATMAIL_VERSION=0.4.1` in `.env`, then
  `docker compose pull` and `docker compose up -d --wait`.
- **Security fix:** in a dependency. Batmail doesn't use the affected parts, so 0.4.0 wasn't
  exposed as far as we know, but the affected versions are no longer shipped.

What changed:

- **`domutils` 4.1.2.** Batmail reads the HTML of mail with `htmlparser2`, to clean a message
  before showing it and to turn HTML into plain text. `htmlparser2` brings `domutils`, and versions
  up to 4.0.2 can take a very long time, or run out of stack, on deeply nested or very wide HTML
  (GitHub advisories for `domutils`, fixed in 4.1.0). Batmail and the two libraries it uses only
  parse HTML and never call those functions, but security scanners flag the image for them. Batmail
  now uses 4.1.2 everywhere, including under the plain-text converter, whose own release still
  asks for the older 3.x line.
- **A draft nested very deep saves.** Batmail writes a plain-text copy of every HTML draft, and
  the converter ran out of stack on HTML nested about 5,000 levels deep, so such a draft couldn't
  be saved. Such a draft now gets a plain-text copy with
  its words and paragraphs, without the rest of the layout. Mail you receive was never affected:
  replies and forwards quote it as plain text.

Known limits: the same as in 0.3.0.

## 0.4.0

"Update DNS" now takes care of DMARC too, and Deliverability shows the result straight away.

- **Migrations:** none.
- **Action needed:** no. Update as usual: set `BATMAIL_VERSION=0.4.0` in `.env`, then
  `docker compose pull` and `docker compose up -d --wait`.
- **Security fix:** no.

What changed:

- **DMARC comes with "Update DNS".** DMARC is the DNS record that tells other mail servers what to
  do with mail that claims to be from your domain but fails its checks. When Batmail manages your
  DNS on Cloudflare and the domain has no DMARC record, **Update DNS on Cloudflare** (in the guided
  setup) and **Fix DNS** (in Admin → Domains) now add `v=DMARC1; p=quarantine`, so such mail goes to
  spam. For a domain that only receives mail, they add `v=DMARC1; p=reject`, so receivers refuse
  any mail claiming to be from it. If the domain already has `p=none`, which lets such mail
  through, they offer the same change and show the record before and after, keeping any reports
  address you set. A stricter record is left alone. Before you confirm, the change list says that
  any other service that sends mail as this domain must also pass SPF or DKIM, or its mail is
  treated the same way.
- **Deliverability checks right after "Update DNS".** It used to show SPF, DKIM and DMARC as
  problems until the next daily check, even after the records were written. Now the check runs as
  soon as the records are written, and again a minute later, asking Cloudflare's nameservers
  directly, so it sees the new values at once.
- **The DMARC advice matches.** Where Batmail doesn't manage your DNS, Deliverability suggests
  `v=DMARC1; p=quarantine` for a domain with no DMARC record, instead of `p=none`, and still
  `p=reject` for a domain that only receives.
- **"All mailboxes" instead of "All domains"** in the selector at the top of the mail sidebar.
- **The demo** turns HTML into plain text correctly: text such as `&amp;lt;` now shows as `&lt;`,
  not `<`.

Known limits: the same as in 0.3.0.

## 0.3.1

A fix for backups on Linux.

- **Migrations:** none.
- **Action needed:** no. Update as usual: set `BATMAIL_VERSION=0.3.1` in `.env`, then
  `docker compose pull` and `docker compose up -d --wait`.
- **Security fix:** no.

What changed:

- **Backups work on Linux whatever your user id.** Batmail runs as user id 1000 inside its
  container. When the install folder belonged to another user (root, on many new servers), it
  couldn't write to `backups/`, so the daily backup and the backup taken before a database change
  failed until you ran `sudo chown 1000 backups`. Now each container starts by giving that user the
  backups folder, and any backup copied into it for a restore, then runs as that user as before.
  If you already ran the command, nothing changes. Backup files belong to user id 1000; read them
  with `sudo` if your own id is different.
- Run without `--user`, `init` now writes its files as the owner of the folder it writes into.

Known limits: the same as in 0.3.0.

## 0.3.0

Batmail is quicker to try and to install: a demo you can click around without installing
anything, a ready-made image so nothing has to be built, and plain words on what it costs, what
to expect without a public address, and where backups go.

- **Migrations:** none.
- **Action needed:** yes, once, to move to the ready-made image: in your checkout run `git pull`,
  set `BATMAIL_VERSION=0.3.0` in `.env`, then `docker compose pull` and
  `docker compose up -d --wait`. From then on, updating means changing `BATMAIL_VERSION` and
  running the last two commands. [Updates](docs/updates.md) has the steps, and how to keep
  building from the code instead.
- **Security fix:** no.

What changed:

- **A demo.** Try Batmail in your browser at https://batmail.vercel.app, without installing it or
  signing up. It is the real interface with made-up mail: three domains, their addresses,
  conversations, labels, routing and settings. You can open, search, label, archive, write and
  "send"; everything stays in your browser, nothing reaches a server or sends mail, and reloading
  the page starts it fresh. The README links to it at the top, and its pictures now show the same
  made-up mail.
- **A ready-made image.** Every release is published as `ghcr.io/ba-tools/batmail`, for Intel and
  ARM machines, tagged with its exact version (`0.3.0`) and with `0.3`, `0` and `latest`. Each image
  carries a record of how it was built and what it contains, which `gh attestation verify` can
  check. An install pins the exact version, so installing and updating no longer build anything,
  and a server with 1 GB of memory is enough.
- **A shorter install.** In an empty folder, one command asks three questions and writes
  `compose.yaml` and `.env`; a second starts Batmail. No copy of the code is needed.
- **What it costs, in the README.** Batmail is free and adds no limits of its own; your mail
  provider may charge. Resend's free plan allows 3 domains, 3,000 emails a month and 100 a day,
  and each email you receive counts toward the 3,000. Its first paid plan is $20 a month for 10
  domains and 50,000 emails, and 100 more domains cost $20 a month. Checked on 21 December 2026;
  the README also gives Cloudflare's and Amazon SES's prices, with a link to each provider's price
  list.
- **Known limits in the README.** Through Resend or Amazon SES, new mail and delivery updates can
  take up to a minute to appear, because Batmail checks for them every minute. Cloudflare
  announces mail at once, and needs a public address for that; the README links to how.
- **Backups say where they are.** The README says backups stay on the machine that runs Batmail
  until you choose a bucket on another service (Cloudflare R2, Amazon S3 or any S3-compatible
  one), and recommends one. **Settings → Backups** and the last setup step show where backups go
  now, with a warning while they are on this machine, and the setup step can add a bucket. A
  bucket in the install's own storage counts as this machine.
- A new full logo: the word batmail, its b taken from the mark.

Known limits:

- Without a public address, new mail and status changes can take about a minute to appear.
- Without a public address, Batmail can't tell a lasting bounce from a full mailbox, so a bounce
  alone doesn't suppress the address, and the reason for it isn't shown.
- Receiving through a public address (webhooks) hasn't carried real mail yet.
- Cloudflare and Amazon SES are still in beta.
- The demo can't connect a provider, set up a real domain, or send or receive mail. Those screens
  show example values.

## 0.2.0

Everyday mail works end to end through Resend without a public address, and Batmail tells you
when something stops working.

- **Migrations:** yes, five: a rule on attached files, received mail's place in the list (existing
  mail moves too), when a send was last checked, the cleanup of finished jobs, and a record of
  what keeps failing (for the warnings). A backup is taken first, as with every update.
- **Action needed:** none.
- **Security fix:** no.

What changed:

- Sent mail now shows whether it was delivered, bounced or reported as spam, without a public
  address. Batmail asks Resend for the status of each recent message until it is final.
- An address that reports your mail as spam is added to your suppressed addresses.
- Batmail warns you when your Resend key stops working, when a domain's DNS no longer checks out,
  and when mail can't be received or sent after several tries. The warning sits under the top
  bar, links to where it's fixed, and goes by itself once it is. Keys and DNS are checked every
  hour.
- A verified domain's DNS record that has since gone or changed now shows as such, with what DNS
  has instead.
- Finished background jobs are cleared after a while, so the database no longer grows on its own.
- Files can be attached and sent when no virus scanner is set up. Before, they stayed at
  "Checking" and the message couldn't be sent.
- Mail fetched late (after Batmail was down, or once a catch-all was set) takes its place in the
  list by when it arrived, instead of the top.
- A short message no longer sits in a screen-tall box, so its attachments and the reply buttons
  stay in view.
- When a background task or a received email fails unexpectedly, the log now says where it went
  wrong (never the mail's content).

Known limits:

- Without a public address, new mail and status changes can take about a minute to appear.
- Without a public address, Batmail can't tell a lasting bounce from a full mailbox, so a bounce
  alone doesn't suppress the address, and the reason for it isn't shown.
- Receiving through a public address (webhooks) hasn't carried real mail yet.
- Cloudflare and Amazon SES are still in beta.
- Batmail is built from its code; there is no ready-made image yet.

## 0.1.0

The first public version.

- **Migrations:** none; this is the first version.
- **Action needed:** none.
- **Security fix:** no.

What is in it:

- One mailbox for any number of domains and addresses, with conversations, labels, search and
  keyboard shortcuts.
- Guided setup in three steps, with DNS records checked by Batmail and added on Cloudflare if you
  want.
- Sending and receiving through Resend. Cloudflare and Amazon SES are in beta.
- Writing with attachments, signatures and drafts, offline too.
- Aliases, a catch-all and rules for each domain.
- Spam scoring on your own machine, warnings on risky files, and optional ClamAV scanning.
- An installable app with notifications, and reading offline if you turn it on.
- Encrypted daily backups, and one before every database change.

Known limits:

- Batmail is built from its code; there is no ready-made image yet.
- With Resend, sent mail stays at "Sent": deliveries and bounces aren't reported back.
