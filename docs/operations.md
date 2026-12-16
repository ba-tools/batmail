# Running Batmail

## Signing in

Batmail has one owner and one secret: the access key. Signing in sets an HttpOnly, Secure,
SameSite=Lax session cookie; the database keeps only a hash of it. Sessions last 30 days from
their last use. Admin → Settings lists them and can sign out every other one. Repeated wrong keys
from one address are slowed down; behind a reverse proxy or tunnel, set `TRUSTED_PROXIES` so
that address is the visitor's ([public-address.md](public-address.md)). Every request that
changes something must come from the app's own origin and carry its CSRF token; signed provider webhooks are the only exception.

## Checks and repairs

`npm run health:ready` checks the web process's dependencies and `npm run health:worker` the
worker's loopback-only readiness. The only public health route is `/api/health/live`.

```bash
npm run catch-up:mail -- --dry-run           # mail a provider holds that Batmail doesn't
npm run catch-up:mail                         # import it
npm run reconcile:storage                     # verify stored files (add --repair to clean up)
npm run webhooks:route -- --apply             # point every domain's webhooks at WEBHOOK_BASE_URL
npm run vault:key -- status                   # vault key versions in use (add, rewrap, remove)
npm run domains:refresh -- --apply            # refresh capabilities and DNS snapshots
npm run recover:outbound -- --attempt-id <id> --provider-message-id <id>   # dry run; --apply
```

## What stays on a device

The service worker caches only the public offline pages and immutable static assets. Signed-in
pages and API responses are network-only and `no-store`. Offline drafts are encrypted in
IndexedDB with a non-exportable device key. Signing out removes all Cache Storage, IndexedDB
state, notifications, badges and service-worker registrations. Every page is `noindex`.
