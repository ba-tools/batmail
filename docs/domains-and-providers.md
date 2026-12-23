# Domains and providers

Each domain picks how it receives and how it sends, through provider connections: Resend,
Cloudflare or Amazon SES. One provider can do both, or two can share the work.

| Provider | Receives | Sends | State |
| --- | --- | --- | --- |
| Resend | Yes | Yes | Ready |
| Cloudflare | Yes | Yes | Beta |
| Amazon SES | Yes, in some regions | Yes | Beta |

**Beta** means it is complete and covered by automated tests, but hasn't been proven with real
mail yet. Try it with a domain you can spare first, and please report what you find.

## Adding a domain

The guided setup does this for your first domain. Later ones are added in Admin.

First add a provider connection in Admin → Providers (`/admin/providers`): a name and a key
(for Resend, a full-access API key). Batmail checks the key live, encrypts it in the vault and
never shows it again. The first connection of a provider is its default; keys rotate in stages
(the old one is kept until you confirm it is revoked at the provider).

Then add a domain in Admin → Domains (`/admin/domains`): pick how it receives and how it sends
(a provider, or none) and, where a provider has several connections, which one. Batmail creates
or adopts the domain at each provider with only the capabilities it serves, lists the DNS records
each provider needs, and where mail is announced by a webhook (Cloudflare) registers it at
`<WEBHOOK_BASE_URL>/api/webhooks/<provider>/<domain-id>`.

Once you say the DNS records are added, Batmail looks them up itself, at the domain's own
nameservers: right away, every five minutes for an hour, then hourly for up to three days. When
they are all there it asks the provider to verify the domain. **Check again** starts over.

Where the domain's nameservers are Cloudflare's, the guided setup can add the records for you:
**Update DNS on Cloudflare** asks for a Cloudflare API token with Zone Read and DNS Edit (the
link opens Cloudflare's page filled in), shows every change, and makes them once you confirm.
The token is encrypted in the vault and used for every domain it covers; rename, replace or
remove it in Admin → Providers. Later, **Fix DNS** in Admin → Domains does the same.

Both take care of DMARC too, the record that tells other mail servers what to do with mail that
claims to be from your domain but fails SPF and DKIM:

- With no DMARC record, they add `v=DMARC1; p=quarantine`, so such mail goes to spam, or
  `v=DMARC1; p=reject` for a domain that only receives, so it is refused.
- A record set to watch only (`p=none`) is raised the same way, showing it before and after;
  its other settings, such as a reports address, stay as they are.
- A stricter record is left alone, and so is one Batmail can't safely change (two DMARC records,
  one with no valid policy, or one handed to another service by a CNAME). Deliverability says
  what to fix.
- A provider that asks for its own DMARC record (Cloudflare's sending) gets that record instead.

If another service also sends mail as the domain, make sure it passes SPF or DKIM before you
confirm, or its mail is treated the same way. Right after the records are written, Batmail runs
the Deliverability check against Cloudflare's nameservers, and again a minute later, so
Admin → Deliverability shows the result without waiting for its daily check.

Finally add the domain's addresses in Admin → Addresses (`/admin/addresses`). Each address
receives and sends; mail to an address that isn't listed there is dropped.

To stop using a domain, open it in Admin → Domains and choose **Archive** or **Delete**.

- **Archive** stops it at once: no new mail comes in, nothing more is sent, and emails not yet
  accepted by a provider are cancelled. Its addresses and mail stay, read-only, under
  **Archived**. **Restore** brings it back with its addresses and mail.
- **Delete** asks you to type the domain's name and deletes everything of it in Batmail: its
  addresses, every email they hold with its attachments, and their drafts.
- **Outside Batmail nothing changes unless you tick it**: removing what Batmail set up at a
  provider, deleting the provider's domain where Batmail created it, and (with Cloudflare DNS)
  deleting or putting back the records **Fix DNS** made, only if they are still exactly as it
  left them.

## Resend

Add a full-access API key. The worker fetches new mail with it every minute
(`WORKER_NOTICE_QUEUE_INTERVAL_MS`), so no public webhook is needed, and any number of domains can
share one Resend account. Without a webhook, the worker also asks Resend how each recent sent
email went, so it shows Delivered, Bounced or Marked as spam within about a minute. An address
that reports your mail as spam is added to your suppressed addresses. Resend's record of a send
doesn't say whether a bounce was permanent, so a bounce alone suppresses nobody; Resend stops
sending to an address that bounced for good, and the next email to it fails and suppresses it.

## Cloudflare (beta)

Receiving goes through Email Routing and sending through Email Sending. The domain's zone must be on the account, and the account needs R2 enabled. Create an account API token with
Zone Read, DNS Edit, Email Routing Rules Edit, Zone Settings Edit, Workers Scripts Edit and
Workers R2 Storage Edit, plus Email Sending Edit to send, and add it with the account ID. For
receiving, Batmail deploys a small relay Worker per domain, a private `batmail-drop-box` R2
bucket (leftovers expire after 14 days) and a catch-all rule to the relay. Mail waits in the drop
box even while Batmail is offline.

**DNS records on Cloudflare** are separate from this, and not beta: Batmail can add them for any
provider, as described above. That is optional. Batmail previews the plan and needs your
confirmation before it creates missing records. It never deletes or replaces unrelated DNS.

## Amazon SES (beta)

Sending goes through SESv2 and receiving through receipt rules. Add an IAM user's access key
with its region. SES receives mail in some regions only; elsewhere the domain can still send
through SES. The key needs, in that region:

- SES: `ses:GetAccount`, `ses:*EmailIdentity*`, `ses:*ConfigurationSet*`, `ses:SendEmail`,
  `ses:SendRawEmail`, and for receiving `ses:DescribeActiveReceiptRuleSet`,
  `ses:*ReceiptRule*`, `ses:SetActiveReceiptRuleSet`
- SNS: `sns:CreateTopic`, `sns:SetTopicAttributes`, `sns:Subscribe`, `sns:ListTopics`, and to
  remove a domain `sns:DeleteTopic`
- SQS: `sqs:CreateQueue`, `sqs:SetQueueAttributes`, `sqs:GetQueueAttributes`, `sqs:ListQueues`,
  `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility`, and to remove a
  domain `sqs:DeleteQueue`
- S3 on `batmail-drop-box-<account>-<region>`: `s3:CreateBucket`, `s3:PutBucketPolicy`,
  `s3:PutBucketPublicAccessBlock`, `s3:PutLifecycleConfiguration`, `s3:GetObject`,
  `s3:DeleteObject`, and to remove a domain `s3:ListBucket` (it lists the domain's waiting mail)
- STS: `sts:GetCallerIdentity`

For each domain Batmail makes, in your account, an SES identity with Easy DKIM, a configuration
set, an SNS topic and a private SQS queue (`batmail-<hash>`), and for receiving a receipt rule
that stores mail in the private drop-box bucket. The worker reads the queue every minute
(`WORKER_NOTICE_QUEUE_INTERVAL_MS`), so no public webhook is needed and mail waits while Batmail
is offline.
