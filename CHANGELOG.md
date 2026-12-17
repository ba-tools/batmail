# Changelog

What changed in each version, in plain words. Every version says whether it changes the database
(**Migrations**), whether you must do something (**Action needed**), and whether it fixes a
security problem (**Security fix**).

Before 1.0.0, any version may change how something works.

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
