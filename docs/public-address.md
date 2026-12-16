# The public address

Batmail uses two addresses:

- **`APP_URL`**, where you open the app, such as `https://mail.example.com`. It can stay private:
  on your network, on a tailnet, or behind a sign-in at your proxy.
- **`WEBHOOK_BASE_URL`**, such as `https://hooks.example.com`: a separate public https hostname
  that serves only the signed webhook paths and refuses everything else.

Only the **Cloudflare** relay needs the webhook address, to announce incoming mail. Each domain
gets its own signed path:

```
https://hooks.example.com/api/webhooks/cloudflare/<domain-id>
```

**Resend and Amazon SES need no public address**: the worker fetches Resend's mail with your API
key and reads SES's queue, both every minute. Push notifications go out from the install and need
nothing coming in either. If you don't receive through Cloudflare, choose "not needed" when `init`
asks, and leave `WEBHOOK_BASE_URL` empty.

Domains set up with a Resend webhook earlier keep it, at
`https://hooks.example.com/api/webhooks/resend/<domain-id>`.

Whichever way you choose, the app also needs https before a phone can install it.

## A Cloudflare Tunnel

The install opens a connection out to Cloudflare; nothing listens on the internet, and it is free.

1. In the Cloudflare dashboard, go to Zero Trust → Networks → Tunnels, create a tunnel
   (Cloudflared type), and copy its token: the long value after `--token` in the install
   command shown. You don't need to run that command.
2. Run `init` and choose the tunnel: paste the token, and give the webhook hostname
   (`https://hooks.example.com`). `init` keeps the token in `.cloudflared-token` (readable only by
   you), mounts it into the `cloudflared` service as a Compose secret, and turns on the `tunnel`
   profile in `.env`.
3. Back in the tunnel's settings, add public hostnames:
   - `hooks.example.com`, path `^/api/webhooks/(resend|cloudflare)/`, service
     `http://web:3000`;
   - optionally `mail.example.com`, service `http://web:3000`, for the app itself. Protect it with
     a Cloudflare Access policy if you like; never put Access in front of the webhook hostname,
     or providers can't reach it.
4. `docker compose up -d --wait`. `docker compose ps` shows `cloudflared` healthy once it is
   connected.

`init` also sets `TRUSTED_PROXIES=1`, so the sign-in limit sees each visitor's own address.

## Your own reverse proxy

Any proxy that serves https works. It should send the webhook hostname's two path prefixes to
the app and refuse the rest. A complete Caddy example, with the app on `127.0.0.1:3000`:

```caddy
hooks.example.com {
	@webhooks path_regexp ^/api/webhooks/(resend|cloudflare)/[0-9a-fA-F-]{36}$
	handle @webhooks {
		reverse_proxy 127.0.0.1:3000
	}
	handle {
		respond 404
	}
}

# The app itself, if this proxy serves it too.
mail.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

Caddy gets and renews the certificates by itself. With the proxy on another machine, set
`BATMAIL_WEB_BIND=0.0.0.0` (Docker installs) and use that machine's address instead of
`127.0.0.1`.

Then set the address with `init --public-address proxy --webhook-url https://hooks.example.com`
(or give it when `init` asks), set `TRUSTED_PROXIES=1`, and recreate the app with
`docker compose up -d --wait`.

## Changing the address

Providers keep the address they were given when the domain was set up. After changing
`WEBHOOK_BASE_URL` (and restarting), open **Settings → Webhook address**: it lists each domain's
webhooks and where they point now, and **Point webhooks here** registers every one at the new
address. A domain the provider refuses is listed with the reason; the others still change. The
same action runs from the command line with `npm run webhooks:route -- --apply` (without
`--apply` it only reports).

Settings also says when the address can't work: missing, not https, with a path, or the same
hostname as the app.

## Who is the visitor: TRUSTED_PROXIES

Wrong access keys are limited per visitor address: 10 failures in 15 minutes. Behind a proxy,
every request comes from the proxy, which adds the visitor's address to `X-Forwarded-For`.
`TRUSTED_PROXIES` says how many proxies to step back through:

| In front of the app | `TRUSTED_PROXIES` |
| --- | --- |
| nothing | `0` (the default) |
| a Cloudflare Tunnel | `1` |
| Caddy, nginx or another proxy | `1` |
| Caddy behind Cloudflare's proxy | `2` |

Too low, and all visitors share one limit (safe, but one person's typos slow everyone). Too high,
and a visitor can pick their own address by sending a made-up `X-Forwarded-For`. Addresses
further left than the number allows are never believed.
