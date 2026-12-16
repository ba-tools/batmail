# Security policy

## Reporting a problem

Please report security problems privately, never in an issue, a discussion or a pull request:

**[Report a vulnerability](https://github.com/ba-tools/batmail/security/advisories/new)** (the
Security tab, then "Report a vulnerability"). Only the maintainers can read it.

Say which version you run, what an attacker could do, and the steps to see it. Use an install and
accounts of your own, and leave out real mail and keys.

What happens next:

- a first reply within 3 working days, and news at least once a week after that;
- critical and high problems fixed in the next patch release;
- a security advisory published with the fix, at most 90 days after the report. We credit you if you
  would like that.

There is no bug bounty.

## Supported versions

Only the latest version gets fixes.

## What is covered

The app and its default install. These are not:

- the mail providers' own services;
- mistakes in how an install is set up, such as a lost or shared `.env`;
- attacks that only send a lot of traffic;
- tricking people rather than the software.

We won't take action against anyone who looks for problems in good faith, on their own install,
and gives us time to fix what they find.

## What stays your job

- Keep `.env` private. Whoever holds it can open your mail.
- Keep copies of `VAULT_MASTER_KEY` and `BACKUP_ENCRYPTION_KEY` off the machine.
- Use https for any address other people's networks can reach.
- Install updates.
