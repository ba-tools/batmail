# Contributing to Batmail

Thank you for helping. Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Bugs and ideas

- **A bug:** open an [issue](https://github.com/ba-tools/batmail/issues). Say what you did, what you
  expected and what happened, with your Batmail version and mail provider.
- **An idea or a question:** start a
  [discussion](https://github.com/ba-tools/batmail/discussions).
- **A security problem:** don't open an issue. Report it privately, as
  [SECURITY.md](SECURITY.md) describes.

Issues and logs are public. Take out real addresses, mail content, keys and hostnames first.

## Code

**We can't take code from outside yet.** Contributions will need a short contributor agreement, and
it isn't ready. Until it is, pull requests will be closed, however good they are, so please open an
issue instead. This page will say when that changes.

You are welcome to run, change and share your own copy under the [licence](LICENSE).

## Running it from the code

You need Node 24 and Docker.

```bash
npm ci
npm run init
docker compose up -d --wait postgres s3 s3-buckets
npm run migrate
npm run dev          # the web app on http://localhost:3000
npm run worker       # the worker, in a second terminal
```

The same `.env` serves the checkout and the containers: inside a container, a `127.0.0.1`
database or storage address means the Compose service.

- `CLAMAV_HOST` and `CLAMAV_PORT` point at clamd. Without them, files are stored as unscanned and
  download normally; risky files (programs, macros, disguised names) still need a confirmation.
- `DEV_ALLOWED_ORIGINS` lists extra hosts allowed to load the development server.

## The checks

```sh
npm run lint && npm run typecheck && npm run lint:deps && npm test && npm run build
```

The database suites and migration checks need `BATMAIL_MIGRATION_VALIDATION=1` and a loopback,
otherwise empty Postgres reached as the `postgres` user and database. They migrate a fresh
database, check the grants and the final schema, run the SQL invariant checks, prove the deploy
guards refuse an unknown or failed history, and run the database-backed test suites. Never point
them at a database you use.

```sh
docker run -d --name batmail-check-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55432:5432 postgres:17
BATMAIL_MIGRATION_VALIDATION=1 \
  MIGRATION_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55432/postgres \
  npm run db:validate:migrations
```

End-to-end tests (`npm run test:e2e`) run the real pages against a database named `batmail_e2e`
on the Postgres in `E2E_DATABASE_URL`.

`npm run screenshots` draws the pictures in `docs/images/` again, from example mail, with the same
`E2E_DATABASE_URL`.
