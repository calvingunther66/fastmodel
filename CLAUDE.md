# fastmodel — project guide

> Orientation for anyone (human or AI assistant) picking this repo up fresh —
> e.g. a new Claude Code session on the Raspberry Pi with no prior chat history.
> Read this first, then the linked docs for detail.

## What this project is

It extracts a **clinical work schedule from an Excel workbook** and serves it as a
small **web app** with **live per-person calendar feeds** (`.ics`) that phones can
subscribe to. It was built for a midwifery/OB schedule where shifts are encoded by
**position inside a box** (top = day, bottom = night) rather than as plain text.

Two layers:

1. **`schedule_extractor/`** — a Python library/CLI that parses the workbook into
   structured JSON. The important parser is the **roster** parser
   (`roster_extractor.py`); the generic grid/OCR parser is a secondary fallback.
2. **`server/` + `web/`** — a FastAPI backend and a React (Vite) frontend, run as
   **one process**, intended to self-host on a Raspberry Pi behind the user's
   domain. **Per-person accounts** with roles/capabilities (a bootstrap admin from
   env); admins upload the `.xlsx` and manage accounts; members view the team,
   get a live calendar link, call out of shifts, and offer days they can cover.
   All state persists in `data/` (the Docker volume) — see `docs/ACCOUNTS.md`.

## Read next (detailed docs)

| Doc | What's in it |
|-----|--------------|
| **`PI_SETUP.md`** | **Full Pi setup & handoff guide** — the whole-project story (current + past work) plus exact clean-Pi-to-live steps, first-run config, automation, backups, troubleshooting. Hand this to whoever sets up the Pi. |
| **`docs/SCHEDULE_FORMAT.md`** | **The domain knowledge** — exact workbook layout, every shift code, every shift time, colours, availability rules. Most of this came from the schedule owner and is NOT derivable from the code. Start here to understand *why* the parser does what it does. |
| **`docs/ACCOUNTS.md`** | Accounts, roles & capabilities, member self-service, and where it lives in code. |
| **`docs/AUTOMATION.md`** | Agent ingestion: API tokens, the inbox, the `/claude-mcp` MCP endpoint, scheduling, and the security model. |
| **`docs/DECISIONS.md`** | Decisions made with the owner, rationale, and the list of **open items / future work**. |
| **`docs/CLOUDFLARE.md`** | **Worker deployment** — the TypeScript port in `worker/` that serves the whole app from a Cloudflare Durable Object at `schedule.calvingunther.com` (+ `scheduler.*` alias), migration from a Pi backup, cut-over, differences from the Pi, testing. |
| **`DOCKER.md`** | **Primary deploy:** single container bundling the app + cloudflared tunnel, exposed at `scheduler.calvingunther.com` (no open ports). Includes data persistence + backup. |
| **`DEPLOY_QUICKSTART.md`** | Alternative bare-metal Pi deploy (venv + systemd + Caddy). |
| **`SERVER.md`** | Deploy reference — env vars, HTTPS/Caddy, systemd, and the *why*. |
| **`README.md`** | CLI usage of the extractor + the generic layouts. |

## Repository map

```
schedule_extractor/        Python parser
  roster_extractor.py      ★ main parser: 3-row person blocks, day/mid/night,
                             availability, splits, notes  -> extract_roster(ws)
  definitions.py           ★ codes -> meaning + shift time windows + colour rules
  cli.py / __main__.py     CLI: `python -m schedule_extractor file.xlsx --layout roster`
  workbook.py              generic "auto" layout: routes sheets to cells vs image
  cell_extractor.py        generic date-grid heuristics (fallback)
  image_extractor.py       pull embedded images
  ocr.py                   Tesseract wrapper (optional; degrades if missing)
  output.py / models.py    JSON serialisation + dataclasses (generic layout)

server/                    FastAPI app (serves API + built React app)
  app.py                   routes: auth, /api/*, self-service, /calendar/<token>.ics, SPA
  accounts.py              AccountStore: users.json, PBKDF2 hashing, roles + capabilities
                             + TOTP 2FA + one-time reset codes (F2/F3)
  security.py              login throttle (F1) + TOTP helpers (F2), stdlib-only
  apitokens.py             ApiTokenStore: hashed bearer tokens for agent access
  automation.py            inbox watch + idempotent "ingest latest" (added/updated/unchanged)
  mcp.py                   minimal MCP JSON-RPC server (tools) for the agent endpoint
  roster.py                StaffRoster: roster.json + quals()/engine_quals() (A1)
  store.py                 ScheduleStore: upload/parse/persist + tokens + call-outs +
                             offers + contacts + stats + prefs + claims + swaps + templates
                             + vacations (H1) + holidays (H3) + period archive (M1) +
                             re-upload diff capture (M2) + kiosk token (J2)
  coverage.py              cover-suggestion engine (free/move/cascade + deep chains I2),
                             roster-aware + adaptive; qualified-but-off (H2); apply_swaps
  validate.py              ★ schedule validator + fatigue checks (A2/A3)
  generator.py             ★ assisted fairness-aware generator (C1) + vacation block +
                             fairness-debt seeding (K3)
  forecast.py              coverage gap/thin-day forecaster (K2)
  exports.py               CSV exports (D2)
  diff.py                  schedule diffing for re-upload/period compare (M2)
  backup.py                zip/unzip the data dir for backup & restore (L1)
  audit.py                 AuditLog: append-only log + for_person personal feed (J1)
  ical.py                  build_ics(): shifts -> VCALENDAR (+ reminders/location, D3)
  config.py                env-var config + persistent SECRET_KEY + login lockout knobs
  __main__.py              `python -m server` (uvicorn)
  requirements.txt         server-only deps

web/                       React + Vite frontend (built to web/dist)
  src/App.jsx              shell: login + capability-gated tabs
  src/components/          Login, ScheduleGrid, MyCalendar, MyAvailability (prefs+swaps),
                             OpenShifts, Coverage, Admin (upload+issues), Create (builder
                             +generator), Roster, Users, Insights (equity), Activity
  src/api.js, utils.js     fetch wrapper, date/colour helpers

worker/                    TypeScript Cloudflare Worker port of everything above (see
                             docs/CLOUDFLARE.md): src/ mirrors schedule_extractor/ + server/,
                             test/ holds golden tests generated from the Python code
tests/                     pytest (113 tests) — run with `python -m pytest`
tools/make_sample.py       generate a synthetic workbook for the generic layout
docs/                      detailed documentation (see table above)

Dockerfile                 multi-stage: build web -> python runtime + cloudflared
docker/entrypoint.sh       runs uvicorn + cloudflared together in one container
docker-compose.yml         one-command run; reads secrets from .env
.env.example               template for .env (APP_PASSWORD, SECRET_KEY, TUNNEL_TOKEN)

data/                      RUNTIME state (uploaded xlsx, parsed json, tokens) — gitignored
real_samples/              the owner's real workbook + outputs — gitignored (PII)
```

★ = the files that carry the real logic; start there.

## Quick start

### Parse a workbook to JSON (CLI)
```bash
pip install -r requirements.txt
python -m schedule_extractor path/to/schedule.xlsx --layout roster \
  --sheet "June 21 - July 18, 26" -o out.json --pretty
```

### Run the web app
```bash
pip install -r requirements.txt -r server/requirements.txt
cd web && npm install && npm run build && cd ..
APP_PASSWORD='something' python -m server      # http://localhost:8000
```
Full Pi/deploy instructions: **`SERVER.md`**.

### Tests
```bash
python -m pytest            # all should pass
cd web && npm run build     # frontend must compile
cd worker && npm test && npx tsc --noEmit   # Worker port; golden tests vs. the Python code
```
If you change Python behaviour, regenerate the golden fixtures
(`python tools/make_golden.py`, `make_golden_engine.py`, `make_golden_http.py`, with
`PYTHONPATH=.` and a scratch `DATA_DIR`) and port the change to `worker/src/`.

## How the data flows

```
.xlsx ──extract_roster()──▶ schedule dict ──ScheduleStore──▶ data/schedule.json
                                   │                               │
                                   │                        /api/schedule (React grid)
                                   └────build_ics()────────▶ /calendar/<token>.ics (live feed)
```

The parsed **schedule dict** is the contract between layers. Its shape (per person:
`shifts[]` with `date/code/shift_type/category/meaning/start/end/crosses_midnight/
available/approved/split_day`, plus `unavailable[]` and `notes[]`) is documented in
`docs/SCHEDULE_FORMAT.md` and produced by `extract_roster` in `roster_extractor.py`.

## Conventions / guardrails

- **Never commit**: `real_samples/` (real names + phone numbers — PII), `data/`
  (runtime uploads/tokens), `web/node_modules/`, `web/dist/`. These are gitignored.
- **Codes/timings live in one place**: `schedule_extractor/definitions.py`. To add
  or change a code, location, or shift time, edit that file (and add a test).
- After changing the parser, run `python -m pytest`. After changing the frontend,
  run `npm run build`.
- The schedule owner is in **San Diego** (Pacific Time); calendar events default to
  `America/Los_Angeles` (override via `TIMEZONE`).

## Known open items

See `docs/DECISIONS.md` for the full list. Highlights:
- The clinic **split** (morning/afternoon via a coloured "center bar") is encoded
  but hasn't been seen in a real file yet, so the detection is unverified.
- `E` (Education), `MC` (Mid City), `NRP` (Neonatal Resuscitation Program course)
  and `JD` (jury duty) are now defined. Mid City runs the standard clinic day
  (owner-confirmed). Open: whether `E`/`NRP` have fixed hours.
- **The workbook carries threaded Excel comments that the parser ignores** — they
  hold vacation approvals, call-out reasons, and coordinator decisions that exist
  nowhere else in the file. See `docs/DECISIONS.md`.
- `ENC`/`NTAS` full names unconfirmed; `*` and `UL` intentionally left undefined.
- Auto-sheet picker takes the tab with the most data, which is often a "Working"
  tab — sometimes correctly, since the tidily-named tab can be an empty template.
  The Upload screen's dropdown overrides it.
- Not built yet: a "who can cover a called-out shift" view; CSV / push-to-Google
  export.

**Reading the spreadsheet's colours:** only *relative* colour means anything.
Weekend columns are shaded pale green for everyone and each day box is a single
fill spanning two rows, so any absolute test ("is it green?", "is it filled?")
reads styling as data. Compare against the column baseline — `docs/SCHEDULE_FORMAT.md`
§4.
