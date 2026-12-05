"""HTTP-level golden scenario. Runs one scripted sequence of requests against the real
FastAPI app (Python) and records status/type/body for each step; the Worker's vitest
replays the same steps against the TypeScript app and compares. Also writes a backup zip
made by the Python app, which the Worker test restores (the migration path).

Run from the repo root:  python tools/make_golden_http.py
"""
import base64
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "worker" / "test" / "fixtures"
tmp = tempfile.mkdtemp(prefix="goldenhttp")
os.environ.update(DATA_DIR=tmp, APP_USERNAME="admin", APP_PASSWORD="golden-pass",
                  SECRET_KEY="golden-secret", TIMEZONE="America/Los_Angeles")
os.environ.pop("PUBLIC_BASE_URL", None)
sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient  # noqa: E402

from server import app as appmod  # noqa: E402
from server.security import _hotp  # noqa: E402
import time  # noqa: E402

# ---- fixture workbooks: A (roster_00), B (A with edits, same period), C (roster_05) ----
shutil.copy(FIX / "roster_00.xlsx", FIX / "http_a.xlsx")
shutil.copy(FIX / "roster_05.xlsx", FIX / "http_c.xlsx")
wb = openpyxl.load_workbook(FIX / "roster_00.xlsx")
ws = wb["Tab 0"]
edits = 0
for row in ws.iter_rows(min_row=4, max_row=12, min_col=2, max_col=12):
    for c in row:
        if isinstance(c.value, str) and c.value.strip().upper() in ("BC", "HC", "T") and edits < 3:
            c.value = "MOS"
            edits += 1
wb.save(FIX / "http_b.xlsx")

sched = json.loads((FIX / "roster_00.json").read_text())["Tab 0"]
people = [p["name"] for p in sched["people"] if p["name"]]
worked = [(p["name"], s) for p in sched["people"] if p["name"] for s in p["shifts"] if s["category"] == "location"]
P0, P1, P2 = people[0], people[1], people[2]
t0 = next(w for w in worked if w[0] == P0)
t1 = next(w for w in worked if w[0] == P1)
t2 = next(w for w in worked if w[0] == P2)
vac = next(((n, s) for n, s in worked if False), None)

STEPS = []
VARS = {}
clients = {}


def client(name):
    if name not in clients:
        clients[name] = TestClient(appmod.app, base_url="http://testserver")
    return clients[name]


def sub(o):
    if isinstance(o, str):
        for k, v in VARS.items():
            o = o.replace("${%s}" % k, v)
        return o
    if isinstance(o, dict):
        return {k: sub(v) for k, v in o.items()}
    if isinstance(o, list):
        return [sub(v) for v in o]
    return o


def dig(o, path):
    for part in path.split("."):
        o = o[int(part)] if isinstance(o, list) else o[part]
    return o


import re  # noqa: E402

TS_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}")
DATE_RE = re.compile(r"(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (January|February|March|April|May|June|July|August|September|October|November|December) \d+")
VOLATILE_KEYS = {"days_until", "evaluated_from", "secret", "otpauth_uri", "inbox", "spreadsheets", "data_dir", "total_bytes", "files"}


def norm(o, key=None):
    if key in VOLATILE_KEYS and o is not None:
        return "<%s>" % key
    if isinstance(o, dict):
        return {k: norm(v, k) for k, v in o.items()}
    if isinstance(o, list):
        return [norm(v) for v in o]
    if key in VOLATILE_KEYS and o is not None:
        return "<%s>" % key
    if isinstance(o, str):
        if TS_RE.match(o):
            return "<ts>"
        for k, v in sorted(VARS.items(), key=lambda kv: -len(kv[1])):
            if len(v) >= 6 and k not in ("otp_secret",):
                o = o.replace(v, "<$%s>" % k)
        o = DATE_RE.sub("<date>", o)
        o = re.sub(r"DTSTAMP:\S+", "DTSTAMP:<ts>", o)
        o = re.sub(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[0-9.+:Z]*", "<ts>", o)
        o = re.sub(r'"inbox": "[^"]*"', '"inbox": "<inbox>"', o)
        o = re.sub(r'"spreadsheets": \d+', '"spreadsheets": 0', o)
        return o
    return o


def step(method, path, *, as_=None, json_body=None, form=None, files=None, raw=None, headers=None,
         capture=None, capture_tokens=False, otp_from=None, note=""):
    st = {"method": method, "path": path, "as": as_, "json": json_body, "form": form, "files": files,
          "headers": headers, "capture": capture, "capture_tokens": capture_tokens, "otp_from": otp_from,
          "raw_file": raw, "note": note}
    STEPS.append(st)
    c = client(as_ if as_ and not as_.startswith("bearer:") else "anon:" + (as_ or ""))
    hdrs = dict(sub(headers) or {})
    if as_ and as_.startswith("bearer:"):
        hdrs["Authorization"] = "Bearer " + VARS[as_.split(":", 1)[1]]
    body = sub(json_body)
    if otp_from:
        body = dict(body)
        body["otp"] = _hotp(VARS[otp_from], int(time.time() // 30))
        st["json"] = {**json_body, "otp": "<from:%s>" % otp_from}
    kw = {}
    if body is not None:
        kw["json"] = body
    if files:
        kw["files"] = {k: (v, (FIX / v).read_bytes()) for k, v in files.items()}
        if form:
            kw["data"] = sub(form)
    if raw:
        kw["content"] = (FIX / raw).read_bytes()
        hdrs.setdefault("content-type", "application/octet-stream")
    r = c.request(method, sub(path), headers=hdrs, **kw)
    ctype = r.headers.get("content-type", "").split(";")[0]
    out = {"status": r.status_code, "ctype": ctype}
    if ctype == "application/json":
        data = r.json()
        if capture:
            for var, p in capture.items():
                VARS[var] = str(dig(data, p))
        if capture_tokens:
            for row in data:
                VARS["tok:" + row["name"]] = row["ics_url"].rsplit("/", 1)[1].rsplit(".", 1)[0]
        out["body"] = norm(data)
    elif ctype in ("text/csv", "text/calendar", "text/html", "application/atom+xml"):
        out["body"] = norm(r.text)
    elif r.content:
        out["bytes"] = True
    st["expect"] = out
    return r


# ====================================================================== scenario
step("GET", "/healthz")
step("GET", "/api/me", note="anonymous")
step("GET", "/api/schedule", note="needs auth")
step("POST", "/api/login", as_="admin", json_body={"username": "admin", "password": "wrong"})
step("POST", "/api/login", as_="admin", json_body={"username": "admin", "password": "golden-pass"})
step("GET", "/api/me", as_="admin")
step("GET", "/api/schedule", as_="admin", note="empty")
step("GET", "/api/people", as_="admin")
step("GET", "/api/roster", as_="admin")
step("GET", "/api/codes", as_="admin")
step("GET", "/api/capabilities", as_="admin")
step("POST", "/api/schedule/upload", as_="admin", files={"file": "http_a.xlsx"})
step("GET", "/api/schedule", as_="admin")
step("GET", "/api/people", as_="admin", capture_tokens=True)
step("GET", "/healthz")
step("GET", "/api/archive", as_="admin")
step("GET", "/api/schedule/last-diff", as_="admin", note="no diff yet")
step("POST", "/api/schedule/upload", as_="admin", files={"file": "http_b.xlsx"}, note="re-upload -> diff")
step("GET", "/api/schedule/last-diff", as_="admin")
step("GET", "/api/archive", as_="admin")
step("POST", "/api/schedule/upload", as_="admin", files={"file": "http_c.xlsx"}, note="second period")
step("GET", "/api/archive", as_="admin")
step("GET", "/api/archive/diff?a=2027-12-31..2028-01-27&b=2028-01-21..2028-02-03", as_="admin")
step("GET", "/api/archive/view?period=2027-12-31..2028-01-27", as_="admin")
step("GET", "/api/archive/view?period=2020-01-01..2020-01-02", as_="admin")
step("GET", "/api/archive/view?period=../../etc/passwd", as_="admin")
step("POST", "/api/archive/activate", as_="admin", json_body={"period": "2027-12-31..2028-01-27"})
step("POST", "/api/archive/activate", as_="admin", json_body={"period": "nope"})
step("POST", "/api/schedule/reparse", as_="admin", json_body={"sheet": "Tab 0"})
step("POST", "/api/schedule/reparse", as_="admin", json_body={})
step("GET", "/api/people", as_="admin", capture_tokens=True)

# users + roles
step("POST", "/api/users", as_="admin", json_body={"username": "alice", "password": "alice-pass", "role": "member", "person": P0, "capabilities": ["manage_coverage", "bogus"]})
step("POST", "/api/users", as_="admin", json_body={"username": "alice", "password": "x"})
step("POST", "/api/users", as_="admin", json_body={"username": "", "password": "x"})
step("POST", "/api/users", as_="admin", json_body={"username": "bob", "password": "bob-pass", "role": "member", "person": P1})
step("POST", "/api/users", as_="admin", json_body={"username": "carol", "password": "carol-pass", "role": "member", "person": P2, "capabilities": ["manage_swaps", "export", "view_leaderboard", "tune_scoring", "generate_schedule", "manage_roster", "upload", "automate"]})
step("GET", "/api/users", as_="admin")
step("PATCH", "/api/users/bob", as_="admin", json_body={"capabilities": ["export"], "person": P1})
step("PATCH", "/api/users/nobody", as_="admin", json_body={"role": "admin"})
step("PATCH", "/api/users/admin", as_="admin", json_body={"role": "member"})
step("DELETE", "/api/users/admin", as_="admin")
step("POST", "/api/login", as_="alice", json_body={"username": "alice", "password": "alice-pass"})
step("POST", "/api/login", as_="bob", json_body={"username": "bob", "password": "bob-pass"})
step("POST", "/api/login", as_="carol", json_body={"username": "carol", "password": "carol-pass"})
step("GET", "/api/users", as_="bob", note="forbidden")
step("GET", "/api/audit", as_="bob", note="forbidden")
step("GET", "/api/audit?limit=5", as_="alice", note="oversight via manage_coverage")

# roster
step("POST", "/api/roster", as_="carol", json_body={"staff": [
    {"name": n, "clinics": ["BC", "HC", "CV", "T", "MOS"], "employment": "per_diem" if i % 2 else "career", "seniority": i == 0, "works_nights": i != 1}
    for i, n in enumerate(people)]})
step("POST", "/api/roster", as_="carol", json_body={"staff": "nope"})
step("GET", "/api/roster", as_="bob")

# validation / forecast / generate
step("GET", "/api/schedule/issues", as_="bob")
step("GET", "/api/coverage/forecast", as_="alice")
step("GET", "/api/coverage/forecast", as_="bob")
step("POST", "/api/schedule/generate", as_="carol", json_body={"start": "2028-03-01", "end": "2028-03-10"})
step("POST", "/api/schedule/generate", as_="carol", json_body={"start": "2028-03-01"})

# preferences
step("POST", "/api/me/prefs", as_="alice", json_body={"no_weekdays": [0, "2", 9, "x"], "prefer_nights": True, "max_consecutive": "4", "reminder_minutes": 30, "note": "  hi  "})
step("GET", "/api/me/prefs", as_="alice")
step("GET", "/api/me/prefs", as_="admin", note="admin has no person -> 400")

# holidays + vacations
step("POST", "/api/holidays", as_="alice", json_body={"date": t0[1]["date"], "label": " Big Day "})
step("POST", "/api/holidays", as_="alice", json_body={"date": "nope"})
step("POST", "/api/holidays", as_="alice", json_body={})
step("GET", "/api/holidays", as_="bob")
step("GET", "/api/vacations", as_="bob")
step("POST", "/api/vacations/decide", as_="alice", json_body={"person": P0, "date": "2028-01-05", "status": "approved"})
step("POST", "/api/vacations/decide", as_="alice", json_body={"person": P0, "date": "2028-01-05", "status": "weird"})

# call-outs, coverage
tgt = {"name": t0[0], "date": t0[1]["date"], "shift_type": t0[1]["shift_type"]}
step("POST", "/api/coverage/propose", as_="alice", json_body=tgt)
step("POST", "/api/coverage/propose", as_="bob", json_body=tgt)
step("POST", "/api/coverage/sick", as_="alice", json_body={**tgt, "code": t0[1]["code"], "reason": "flu"})
step("GET", "/api/coverage/callouts", as_="bob")
step("GET", "/api/open-shifts", as_="bob")
step("GET", "/api/open-shifts", as_="admin")
step("POST", "/api/me/offer", as_="bob", json_body={"date": tgt["date"], "note": "can help"})
step("GET", "/api/availability", as_="alice")
step("POST", "/api/me/claim", as_="carol", json_body=tgt)
step("GET", "/api/open-shifts", as_="carol")
step("POST", "/api/coverage/simulate", as_="alice", json_body=tgt)
step("POST", "/api/coverage/approve-claim", as_="alice", json_body={**tgt, "claimer": P2})
step("GET", "/api/coverage/callouts", as_="bob")
step("GET", "/api/schedule", as_="bob")
step("POST", "/api/coverage/unassign", as_="alice", json_body=tgt)
step("POST", "/api/coverage/assign", as_="alice", json_body={**tgt, "covered_by": P1})
step("POST", "/api/coverage/assign", as_="alice", json_body=tgt)
step("POST", "/api/coverage/sick", as_="alice", json_body={"name": t1[0], "date": t1[1]["date"], "shift_type": t1[1]["shift_type"]})
step("POST", "/api/coverage/assign-cascade", as_="alice", json_body={"name": t1[0], "date": t1[1]["date"], "shift_type": t1[1]["shift_type"], "mover": P2, "backfill": P0, "from": {"code": t2[1]["code"], "shift_type": t2[1]["shift_type"]}})
step("POST", "/api/coverage/apply-chain", as_="alice", json_body={"name": t2[0], "date": t2[1]["date"], "shift_type": t2[1]["shift_type"], "backfill": P0, "steps": [{"mover": P1, "from": {"code": t1[1]["code"], "shift_type": t1[1]["shift_type"]}, "onto_code": t2[1]["code"], "onto_type": t2[1]["shift_type"]}]})
step("POST", "/api/coverage/clear", as_="alice", json_body={"name": t1[0], "date": t1[1]["date"], "shift_type": t1[1]["shift_type"]})
step("POST", "/api/me/callout", as_="bob", json_body={"date": t1[1]["date"], "shift_type": t1[1]["shift_type"], "code": t1[1]["code"]})
step("POST", "/api/me/callout/clear", as_="bob", json_body={"date": t1[1]["date"], "shift_type": t1[1]["shift_type"]})
step("POST", "/api/me/callout", as_="admin", json_body={"date": "2028-01-01", "shift_type": "day"}, note="no person")
step("GET", "/api/coverage/stats", as_="alice")
step("GET", "/api/coverage/leaderboard", as_="carol")
step("GET", "/api/coverage/leaderboard", as_="bob")
step("GET", "/api/coverage/settings", as_="bob")
step("POST", "/api/coverage/settings", as_="carol", json_body={"fairness_weight": 0.8})
step("POST", "/api/coverage/settings", as_="carol", json_body={"fairness_weight": "abc"})
step("POST", "/api/coverage/settings", as_="carol", json_body={"fairness_weight": 7})
step("GET", "/api/coverage/settings", as_="bob")
step("POST", "/api/coverage/propose", as_="alice", json_body={**tgt, "shift_type": "night"})
step("POST", "/api/me/offer/remove", as_="bob", json_body={"date": tgt["date"]})
step("POST", "/api/me/claim/remove", as_="carol", json_body=tgt)

# contacts
step("POST", "/api/me/contact", as_="bob", json_body={"contact": [" 555-1234 ", "", "x@y.z"]})
step("POST", "/api/me/contact", as_="bob", json_body={"contact": "no"})
step("POST", "/api/contact", as_="alice", json_body={"person": P2, "contact": ["C: 1"]})
step("GET", "/api/schedule", as_="bob")

# swaps
step("POST", "/api/me/swap", as_="alice", json_body={"a_date": t0[1]["date"], "a_type": t0[1]["shift_type"], "b_person": P1, "b_date": t1[1]["date"], "b_type": t1[1]["shift_type"]}, capture={"swap_id": "id"})
step("POST", "/api/me/swap", as_="alice", json_body={"a_date": "x"})
step("POST", "/api/me/swap/accept", as_="alice", json_body={"id": "${swap_id}"}, note="wrong party")
step("POST", "/api/me/swap/accept", as_="bob", json_body={"id": "${swap_id}"})
step("POST", "/api/me/swap/accept", as_="bob", json_body={"id": "nope"})
step("POST", "/api/swaps/decide", as_="carol", json_body={"id": "${swap_id}", "decision": "approved"})
step("POST", "/api/swaps/decide", as_="carol", json_body={"id": "${swap_id}", "decision": "meh"})
step("POST", "/api/swaps/decide", as_="carol", json_body={"id": "zzz", "decision": "approved"})
step("GET", "/api/swaps", as_="alice")
step("GET", "/api/schedule", as_="alice")

# vacations after schedule exists
step("GET", "/api/vacations", as_="bob")
step("GET", "/api/coverage/leaderboard", as_="carol")
step("GET", "/api/me/changes", as_="alice")
step("GET", "/api/me/changes", as_="bob")

# templates
step("POST", "/api/templates", as_="carol", json_body={"name": " wk ", "weekday_levels": {"0": ["day"]}})
step("POST", "/api/templates", as_="carol", json_body={"name": " "})
step("GET", "/api/templates", as_="carol")
step("DELETE", "/api/templates/wk", as_="carol")
step("GET", "/api/templates", as_="carol")
step("GET", "/api/templates", as_="bob")

# create schedule from the builder
step("POST", "/api/schedule/create", as_="carol", json_body={"title": "Built", "start": "2028-03-01", "end": "2028-03-07", "assignments": {"ZED, A": {"2028-03-01": {"day": "BC", "night": "HC"}, "2028-03-02": {"mid": "CNV", "day": ""}}, "YAK, B": {"2028-03-01": {"day": "T"}}}})
step("POST", "/api/schedule/create", as_="carol", json_body={"title": "Built"})
step("GET", "/api/schedule", as_="bob")
step("GET", "/api/people", as_="admin", capture_tokens=True)
step("GET", "/api/archive", as_="bob")

# exports
step("GET", "/api/export/schedule.csv", as_="bob", note="needs export")
step("GET", "/api/export/schedule.csv", as_="carol")
step("GET", "/api/export/person/ZED, A.csv", as_="bob")
step("GET", "/api/export/person/NOBODY.csv", as_="bob")

# feeds
step("GET", "/calendar/${tok:ZED, A}.ics")
step("GET", "/calendar/nope.ics")
step("GET", "/feed/${tok:ZED, A}.atom")
step("GET", "/feed/nope.atom")
step("POST", "/api/schedule/upload", as_="admin", files={"file": "http_a.xlsx"}, note="back to A")
step("GET", "/api/people", as_="admin", capture_tokens=True)
step("GET", "/calendar/${tok:%s}.ics" % P0)
step("GET", "/feed/${tok:%s}.atom" % P0)
step("GET", "/feed/${tok:%s}.atom" % P1)

# kiosk
step("GET", "/api/kiosk-token", as_="admin", capture={"kiosk": "token"})
step("GET", "/kiosk/${kiosk}")
step("GET", "/kiosk/wrong")
step("POST", "/api/kiosk-token/rotate", as_="admin", capture={"kiosk2": "token"})
step("GET", "/kiosk/${kiosk}")
step("GET", "/kiosk/${kiosk2}")
step("GET", "/api/kiosk-token", as_="bob")

# api tokens + MCP (automation without inbox is Worker-specific; only the shared tools are golden)
step("POST", "/api/tokens", as_="admin", json_body={"name": "agent1", "capabilities": ["automate", "bogus"]}, capture={"api_token": "token", "api_token_id": "id"})
step("GET", "/api/tokens", as_="admin")
step("POST", "/claude-mcp", as_="bearer:api_token", json_body={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
step("POST", "/claude-mcp", as_="bearer:api_token", json_body={"jsonrpc": "2.0", "id": 2, "method": "ping"})
step("POST", "/claude-mcp", as_="bearer:api_token", json_body={"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "schedule_status", "arguments": {}}})
step("POST", "/claude-mcp", as_="bearer:api_token", json_body={"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "validate_latest", "arguments": {}}})
step("POST", "/claude-mcp", as_="bearer:api_token", json_body={"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "coverage_plan", "arguments": tgt}})
step("POST", "/claude-mcp", as_="bearer:api_token", json_body={"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "nope", "arguments": {}}})
step("POST", "/claude-mcp", as_="bearer:api_token", json_body={"jsonrpc": "2.0", "id": 7, "method": "bogus"})
step("POST", "/claude-mcp", as_="bearer:api_token", json_body={"jsonrpc": "2.0", "method": "notifications/initialized"})
step("POST", "/claude-mcp", as_="bearer:api_token", json_body=[{"jsonrpc": "2.0", "id": 8, "method": "ping"}, {"jsonrpc": "2.0", "method": "notifications/x"}])
step("POST", "/claude-mcp", as_="bob", json_body={"jsonrpc": "2.0", "id": 1, "method": "ping"})
step("GET", "/api/schedule", as_="bearer:api_token")
step("GET", "/api/users", as_="bearer:api_token", note="token lacks manage_users")
step("DELETE", "/api/tokens/${api_token_id}", as_="admin")
step("POST", "/claude-mcp", as_="bearer:api_token", json_body={"jsonrpc": "2.0", "id": 1, "method": "ping"}, note="revoked")

# 2FA + reset codes + lockout
step("POST", "/api/me/2fa/begin", as_="bob", capture={"otp_secret": "secret"})
step("POST", "/api/me/2fa/enable", as_="bob", json_body={"otp": "000000"})
step("POST", "/api/me/2fa/enable", as_="bob", json_body={}, otp_from="otp_secret")
step("POST", "/api/login", as_="bob2", json_body={"username": "bob", "password": "bob-pass"})
step("POST", "/api/login", as_="bob2", json_body={"username": "bob", "password": "bob-pass", "otp": "123456"})
step("POST", "/api/login", as_="bob2", json_body={"username": "bob", "password": "bob-pass"}, otp_from="otp_secret")
step("POST", "/api/me/2fa/disable", as_="bob", json_body={"password": "bad"})
step("POST", "/api/me/2fa/disable", as_="bob", json_body={"password": "bob-pass"})
step("POST", "/api/users/bob/reset-code", as_="admin", capture={"reset": "code"})
step("GET", "/api/users", as_="admin")
step("POST", "/api/reset-password", json_body={"username": "bob", "code": "WRONG123", "new_password": "n"})
step("POST", "/api/reset-password", json_body={"username": "bob", "code": "${reset}", "new_password": "bob-new"})
step("POST", "/api/reset-password", json_body={"username": "bob", "code": "${reset}", "new_password": "again"})
step("POST", "/api/users/nobody/reset-code", as_="admin")
step("POST", "/api/login", as_="bob3", json_body={"username": "bob", "password": "bob-new"})
for _ in range(5):
    step("POST", "/api/login", as_="mallory", json_body={"username": "Mallory", "password": "no"})
step("POST", "/api/login", as_="mallory", json_body={"username": "mallory", "password": "no"}, note="locked")
step("POST", "/api/login", as_="mallory2", json_body={"username": "admin", "password": "golden-pass"})
step("PATCH", "/api/users/bob", as_="admin", json_body={"password": "bob-three"})
step("POST", "/api/login", as_="bob4", json_body={"username": "bob", "password": "bob-three"})
step("DELETE", "/api/users/bob", as_="admin")
step("DELETE", "/api/users/bob", as_="admin")

# misc
step("GET", "/api/ops", as_="admin")
step("POST", "/api/logout", as_="alice")
step("GET", "/api/me", as_="alice")
step("GET", "/api/audit?limit=12", as_="admin")
step("GET", "/api/audit?limit=100000", as_="admin")
step("GET", "/api/coverage/stats", as_="admin")

# backup written by the Python app, restored by the Worker in a separate test
r = client("admin").get("/api/backup")
assert r.status_code == 200
(FIX / "pi_backup.zip").write_bytes(r.content)
post = {}
for path in ["/api/schedule", "/api/users", "/api/people", "/api/archive", "/api/coverage/callouts",
             "/api/swaps", "/api/vacations", "/api/holidays", "/api/roster", "/api/coverage/stats"]:
    post[path] = client("admin").get(path).json()
(FIX / "pi_backup.json").write_text(json.dumps(post))
(FIX / "pi_backup_logins.json").write_text(json.dumps({
    "ok": [["alice", "alice-pass"], ["carol", "carol-pass"], ["admin", "golden-pass"], ["bob", "bob-three"]][:3],
}))
(FIX / "http_scenario.json").write_text(json.dumps(STEPS))
print("steps", len(STEPS), "backup bytes", len(r.content))
shutil.rmtree(tmp, ignore_errors=True)
