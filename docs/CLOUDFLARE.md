# Cloudflare Worker deployment

The whole app (API + the built React app from `web/dist`) can run as a single
**Cloudflare Worker** instead of on the Raspberry Pi. The Python app in `server/`
is unchanged and remains the **fallback** (see `PI_SETUP.md` / `DOCKER.md`).

* Live hostname: **`schedule.calvingunther.com`**
* Legacy hostname for already-subscribed calendars: **`scheduler.calvingunther.com`**
  (same paths, so every existing `/calendar/<token>.ics` URL keeps working once it is pointed
  at the Worker — see *Cut-over* below)

## How it is built

```
worker/
  wrangler.jsonc      Worker config: DO binding + SQLite migration, assets, custom domains
  src/index.ts        Worker entry + the `Scheduler` Durable Object (the whole app lives in it)
  src/app.ts          all routes (port of server/app.py)           ┐
  src/store.ts        schedule/stats/call-outs/swaps/…  (store.py) │ same JSON shapes, so
  src/accounts.ts …   accounts, api tokens, audit, roster, mcp …   │ web/ needs no changes
  src/coverage.ts, validate.ts, generator.ts, forecast.ts, ical.ts … ┘ engines
  src/xlsx.ts, roster_extractor.ts, definitions.ts   workbook reader + roster parser
  src/files.ts        synchronous "file system" over the Durable Object's SQLite
  test/               golden tests against the Python implementation (see Testing)
```

**One SQLite-backed Durable Object** (`Scheduler`, id `main`) holds all state, so the Python
code's synchronous, single-process file semantics port almost line for line. Every former
`DATA_DIR` file (`users.json`, `schedule.json`, `tokens.json`, `overrides.json`, `archive/*.json`,
`current.xlsx`, …) is a key in a small `files` table behind `src/files.ts`; the audit log is a
`lines` table. The outer Worker only forwards `/api/*`, `/calendar/*`, `/feed/*`, `/kiosk/*`,
`/healthz`, `/claude-mcp` to the DO (`run_worker_first`); everything else is served from static
assets with SPA fallback.

Crypto uses `node:crypto` (via the `nodejs_compat` flag): PBKDF2, HMAC (session cookie, TOTP),
SHA-256 (API tokens). Password hashes keep the `pbkdf2_sha256$iters$salt$hash` format.
Under `workerd`, `node:crypto` PBKDF2 has **no 100 000-iteration cap** (that limit is only on
WebCrypto), so the Pi's 200 000-iteration hashes verify unchanged; new hashes use 100 000.

## Configuration

Plain vars live in `wrangler.jsonc` (`TIMEZONE`, `PUBLIC_BASE_URL`, `SESSION_HTTPS_ONLY`).
**Secrets** are set with Wrangler and never written to disk or git:

```bash
cd worker
npx wrangler secret put APP_PASSWORD   # bootstrap admin password (always re-synced on start)
npx wrangler secret put SECRET_KEY     # signs the session cookie; e.g. `openssl rand -hex 32`
npx wrangler secret put APP_USERNAME   # optional, default "admin"
```

Authenticate Wrangler with an API token in the `CLOUDFLARE_API_TOKEN` environment variable
(needs *Workers Scripts: Edit*, *Account Settings: Read*, and *Zone: DNS/Workers Routes* edit for
the custom domains). Local dev: copy secrets into `worker/.dev.vars` (gitignored) and run
`npx wrangler dev`.

## Deploy

```bash
cd worker
npm ci
npm test && npx tsc --noEmit
npm run deploy          # builds ../web, then `wrangler deploy`
```

`wrangler deploy` attaches the `routes` in `wrangler.jsonc` as **Custom Domains**, creating the
DNS record for you. It refuses if a conflicting record already exists, which is how the
`scheduler.*` tunnel record is protected.

### Migrating data from the Pi

1. On the Pi app (signed in as an admin): **Admin → Backup → Download backup** (or
   `GET /api/backup`). That zip holds accounts, calendar tokens, schedule history, vacations,
   audit log, the uploaded workbook, and so on.
2. On the Worker site, sign in with the bootstrap admin and **Restore** that zip
   (`POST /api/restore`). Accounts, passwords, calendar tokens and history carry over; the
   bootstrap admin from the Worker's secrets is re-synced afterwards so you can never be locked out.
   `secret_key` and `inbox/*` in a backup are ignored (the signing key comes from the `SECRET_KEY` secret).
3. Everyone has to sign in again once (session cookies are signed with a different key).

### Cut-over of `scheduler.calvingunther.com`

`scheduler.calvingunther.com` is a CNAME to the Cloudflare Tunnel that reaches the Pi. **Do not
change it until `schedule.calvingunther.com` has been verified.** Then:

1. In the DNS dashboard, remove (or rename) the `scheduler` CNAME record that points at the tunnel
   (the tunnel and the Pi can stay untouched as the fallback).
2. Add `{ "pattern": "scheduler.calvingunther.com", "custom_domain": true }` to `routes` in
   `wrangler.jsonc` and `npm run deploy`. Cloudflare creates the replacement record.
3. To roll back: delete the custom domain on the Worker (Workers & Pages → fastmodel-scheduler →
   Settings → Domains) and re-create the `scheduler` CNAME to `<tunnel-id>.cfargotunnel.com`.

## What differs from the Pi

| | Pi (Python) | Worker |
|---|---|---|
| Inbox folder watcher / `AUTO_INGEST` | yes | **no** — a Worker has no filesystem to watch |
| Getting a workbook in automatically | drop file in `inbox/` | `POST /api/automation/upload` (API token with `automate`, raw `.xlsx` body or multipart `file`, optional `?sheet=`) or the MCP `ingest_workbook` tool |
| `ingest-latest` / MCP `ingest_latest` | newest file in the inbox | re-ingests the stored workbook (use it to pin a different `sheet`) |
| "Today" (open-shift urgency, forecast, kiosk) | container's local date | the date in `TIMEZONE` |
| Backups | zip of `data/` | zip of the same files (`/api/backup`, `/api/restore`) |

The ingest is still idempotent: `unchanged` (same content hash), `updated` (same period, new
content) or `added` (new period).

Example agent push:

```bash
curl -X POST "https://schedule.calvingunther.com/api/automation/upload?filename=June.xlsx" \
  -H "Authorization: Bearer $SCHEDULER_TOKEN" --data-binary @June.xlsx
```

## Testing

`cd worker && npm test` runs 400+ tests, most of them **golden tests generated from the Python code**:

| Generator (run from repo root) | Compared in |
|---|---|
| `python tools/make_golden.py` — 60 fuzzed workbooks + `extract_roster` output | `test/roster.golden.test.ts` |
| `python tools/make_golden_engine.py` — coverage, validator, generator, forecast, diff, CSV, `.ics` | `test/engine.golden.test.ts` |
| `python tools/make_golden_http.py` — a 197-request scenario through the real FastAPI app, plus a backup zip | `test/http.golden.test.ts`, `test/restore.test.ts` |

`test/automation.test.ts` covers the Worker-only ingest paths. Known, deliberate deviations from
the Python app are limited to the table above.

## Limits worth knowing

* One Durable Object serves every request (the app is tiny and single-tenant), and CPU time is
  per request: parsing a workbook and PBKDF2 are the heavy parts. A very large workbook on the
  Workers *Free* plan can exceed the 10 ms CPU limit; the *Paid* plan allows 30 s.
* Pre-existing behaviour kept for parity: saving any call-out rewrites `overrides.json`, which
  also clears pending open-shift claims (same as the Python app).
