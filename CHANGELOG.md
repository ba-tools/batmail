# Changelog

What changed in each version, in plain words. Every version says whether it changes the database
(**Migrations**), whether you must do something (**Action needed**), and whether it fixes a
security problem (**Security fix**).

Before 1.0.0, any version may change how something works.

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
