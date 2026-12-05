/**
 * Port of server/app.py: every route, with identical JSON shapes and status codes.
 * `App.handle()` takes a Request and returns a Response; all state work in between is
 * synchronous (it runs inside a single Durable Object).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { CAPABILITIES, CAPABILITY_PRESETS, AccountStore, hasCap, publicView } from "./accounts";
import { ApiTokenStore } from "./apitokens";
import { AuditLog } from "./audit";
import { Automation } from "./automation";
import { backupFilename, makeBackup, restoreBackup } from "./backup";
import { Config, Env, loadConfig } from "./config";
import { propose as proposeCoverage } from "./coverage";
import { CLINIC_CODES, LOCATIONS, STATUS, isValidIso } from "./definitions";
import { diffSchedules } from "./diff";
import { personCsv, scheduleCsv } from "./exports";
import type { Files } from "./files";
import { forecast as runForecast } from "./forecast";
import { generate as generateDraft } from "./generator";
import { buildIcs } from "./ical";
import * as mcp from "./mcp";
import { StaffRoster } from "./roster";
import { LoginThrottle } from "./security";
import { FileNotFound, ScheduleStore } from "./store";
import { J, HttpError, KeyError, ValueError, cmpStr, daysBetween, pyFloat, pyInt, todayIn } from "./util";
import { summarize, validateSchedule } from "./validate";

const SESSION_MAX_AGE = 14 * 24 * 3600;

interface Ctx {
  req: Request;
  url: URL;
  params: Record<string, string>;
  query: URLSearchParams;
  raw: Uint8Array | null;
  form: { fields: Record<string, string>; files: Record<string, { name: string; bytes: Uint8Array }> } | null;
  user: J | null;
  json(): J;            // body as a dict (422 otherwise)
  jsonOpt(): J | null;  // body as a dict, or null if absent
}
type Result = J | Response;
type Handler = (c: Ctx) => Result;
interface Route { method: string; re: RegExp; keys: string[]; h: Handler }

const detail = (status: number, msg: J, headers: Record<string, string> = {}) => new HttpError(status, msg, headers);
const get = (o: J, k: string, d: J) => (o && k in o ? o[k] : d);
const isObj = (v: J) => v !== null && typeof v === "object" && !Array.isArray(v);

function htmlEscape(s: J): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}
const xmlEscape = (s: J) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function prettyDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${WEEKDAYS[dow]}, ${MONTHS[m - 1]} ${d}`;
}

export class App {
  cfg: Config;
  store: ScheduleStore;
  accounts: AccountStore;
  audit: AuditLog;
  roster: StaffRoster;
  apiTokens: ApiTokenStore;
  automation: Automation;
  throttle: LoginThrottle;
  private routes: Route[] = [];
  private now: () => Date;

  constructor(public files: Files, env: Partial<Env>, opts: { now?: () => Date } = {}) {
    this.now = opts.now ?? (() => new Date());
    this.cfg = loadConfig(env, files);
    this.store = new ScheduleStore(files);
    this.accounts = new AccountStore(files, this.cfg);
    this.audit = new AuditLog(files);
    this.roster = new StaffRoster(files);
    this.apiTokens = new ApiTokenStore(files);
    this.automation = new Automation(this.store, files);
    this.throttle = new LoginThrottle(this.cfg.LOGIN_MAX_ATTEMPTS, this.cfg.LOGIN_LOCKOUT_SECONDS);
    this.defineRoutes();
  }

  private today(): string { return todayIn(this.cfg.TIMEZONE, this.now()); }

  // ------------------------------------------------------------------ session
  private sign(payload: string): string {
    return createHmac("sha256", this.cfg.SECRET_KEY).update(payload).digest("base64url");
  }
  private makeSession(username: string): string {
    const payload = Buffer.from(JSON.stringify({ user: username, iat: Math.floor(this.now().getTime() / 1000) })).toString("base64url");
    return `${payload}.${this.sign(payload)}`;
  }
  private readSession(req: Request): string | null {
    const cookie = req.headers.get("cookie");
    if (!cookie) return null;
    const m = /(?:^|;\s*)session=([^;]+)/.exec(cookie);
    if (!m) return null;
    const [payload, sig] = m[1].split(".");
    if (!payload || !sig) return null;
    const want = Buffer.from(this.sign(payload)), got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (Math.floor(this.now().getTime() / 1000) - data.iat > SESSION_MAX_AGE) return null;
      return typeof data.user === "string" ? data.user : null;
    } catch { return null; }
  }
  private cookieHeader(value: string, maxAge: number): string {
    return `session=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=lax${this.cfg.SESSION_HTTPS_ONLY ? "; Secure" : ""}`;
  }

  private currentUser(req: Request): J | null {
    const authz = req.headers.get("authorization") ?? "";
    if (authz.startsWith("Bearer ")) return this.apiTokens.verify(authz.slice(7).trim());
    const uname = this.readSession(req);
    return uname ? this.accounts.get(uname) : null;
  }
  private requireAuth = (c: Ctx): J => {
    const user = this.currentUser(c.req);
    if (!user) throw detail(401, "not authenticated");
    return user;
  };
  private requireCap = (cap: string) => (c: Ctx): J => {
    const user = this.requireAuth(c);
    if (!hasCap(user, cap)) throw detail(403, `requires '${cap}' permission`);
    return user;
  };
  private requireOversight = (c: Ctx): J => {
    const user = this.requireAuth(c);
    if (user.role === "admin" || hasCap(user, "manage_users") || hasCap(user, "manage_coverage")) return user;
    throw detail(403, "not permitted");
  };
  private ownPerson(user: J): string {
    if (!user.person) throw detail(400, "your account isn't linked to a schedule name; ask an admin");
    return user.person;
  }
  private icsBase(c: Ctx): string {
    return this.cfg.PUBLIC_BASE_URL || c.url.origin;
  }

  // ------------------------------------------------------------------ routing
  private add(method: string, pattern: string, h: Handler): void {
    const keys: string[] = [];
    const src = pattern.split(/(:[A-Za-z_]+)/).map((part) => {
      if (part.startsWith(":")) { keys.push(part.slice(1)); return "([^/]+?)"; }
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }).join("");
    this.routes.push({ method, re: new RegExp(`^${src}$`), keys, h });
  }
  private get(p: string, h: Handler) { this.add("GET", p, h); }
  private post(p: string, h: Handler) { this.add("POST", p, h); }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const method = req.method === "HEAD" ? "GET" : req.method;
    let raw: Uint8Array | null = null;
    let form: Ctx["form"] = null;
    try {
      if (method !== "GET") {
        const ct = req.headers.get("content-type") ?? "";
        if (ct.startsWith("multipart/form-data")) {
          const fd = await req.formData();
          form = { fields: {}, files: {} };
          for (const [k, v] of fd.entries()) {
            if (typeof v === "string") form.fields[k] = v;
            else form.files[k] = { name: v.name, bytes: new Uint8Array(await v.arrayBuffer()) };
          }
        } else raw = new Uint8Array(await req.arrayBuffer());
      }
    } catch {
      return this.errorResponse(new HttpError(400, "invalid request body"));
    }

    let pathname = url.pathname;
    let matchedPath = false;
    for (const r of this.routes) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      matchedPath = true;
      if (r.method !== method) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => { try { params[k] = decodeURIComponent(m[i + 1]); } catch { params[k] = m[i + 1]; } });
      const dec = new TextDecoder();
      const parse = (): J | undefined => {
        if (!raw || raw.length === 0) return undefined;
        try { return JSON.parse(dec.decode(raw)); } catch { throw detail(422, "request body is not valid JSON"); }
      };
      const ctx: Ctx = {
        req, url, params, query: url.searchParams, raw, form, user: null,
        json: () => { const b = parse(); if (!isObj(b)) throw detail(422, "request body must be a JSON object"); return b; },
        jsonOpt: () => { const b = parse(); if (b === undefined || b === null) return null; if (!isObj(b)) throw detail(422, "request body must be a JSON object"); return b; },
      };
      try {
        const out = r.h(ctx);
        return out instanceof Response ? out : this.jsonResponse(out);
      } catch (e) {
        return this.errorResponse(e);
      }
    }
    if (matchedPath) return this.errorResponse(new HttpError(405, "Method Not Allowed"));
    return this.errorResponse(new HttpError(404, "Not Found"));
  }

  private jsonResponse(body: J, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  }
  private errorResponse(e: unknown): Response {
    if (e instanceof HttpError) return this.jsonResponse({ detail: e.detail }, e.status, e.headers);
    console.error("unhandled", e);
    return new Response("Internal Server Error", { status: 500 });
  }

  // ------------------------------------------------------------------ helpers
  private coverageTarget(p: J): [string, string, string] {
    const { name, date, shift_type } = p;
    if (!(name && date && shift_type)) throw detail(400, "name, date and shift_type are required");
    return [name, date, shift_type];
  }
  private propose(name: string, date: string, shiftType: string): J {
    const schedule = this.store.getSchedule() ?? { people: [] };
    return proposeCoverage(schedule, name, date, shiftType, this.store.offersForDate(date),
      this.store.aggregatedStats(), this.store.getFairnessWeight(), this.roster.engineQuals());
  }
  private issuesFor(schedule: J): J[] {
    return validateSchedule(schedule, this.roster.engineQuals(), this.store.listPrefs());
  }

  private describeChange(person: string, entry: J): string {
    const d = entry.details ?? {};
    const a = entry.actor, action: string = entry.action;
    const date = d.date, shift = d.shift;
    const when = date ? ` on ${date}` : "";
    const sh = shift ? ` ${shift}` : "";
    const me = person.toLowerCase();
    const isMe = (k: string) => String(d[k] ?? "").trim().toLowerCase() === me;
    if (action === "assign_cover") {
      if (isMe("name")) return `Your${sh} shift${when} is now covered by ${d.covered_by ?? null}.`;
      if (isMe("covered_by")) return `You were assigned to cover ${d.name ?? null}'s${sh} shift${when}.`;
    }
    if (action === "unassign_cover" && isMe("name")) return `Cover for your${sh} shift${when} was undone — it's open again.`;
    if ((action === "mark_sick" || action === "self_callout") && (isMe("name") || isMe("person"))) return `You were marked out${sh}${when}.`;
    if (action === "clear_callout" && isMe("name")) return `Your call-out${sh}${when} was cleared.`;
    if (action === "decide_vacation" && isMe("person")) return `Your vacation${when} was ${d.status ?? "updated"}.`;
    if (action === "approve_claim" && isMe("claimer")) return `Your offer to cover ${d.name ?? null}'s${sh} shift${when} was approved.`;
    if (action === "decide_swap" && (isMe("a_person") || isMe("b_person"))) return `A swap involving you was ${d.decision ?? "updated"}.`;
    if (action === "propose_swap" && isMe("with")) return `${a} proposed a shift swap with you.`;
    if ((action === "apply_chain" || action === "assign_cascade") && (isMe("mover") || isMe("backfill"))) return `You were moved to help cover a shift${when}.`;
    return `${action.replace(/_/g, " ")}${when}.`;
  }

  private eligibleToCover(person: string, co: J): [boolean, string] {
    const quals = this.roster.engineQuals();
    const code = String(co.code || "").toUpperCase();
    if (quals !== null) {
      const meta = quals[person.toUpperCase()];
      if (!meta) return [false, "not on the roster"];
      if (co.shift_type === "night" && !(meta.works_nights ?? true)) return [false, "doesn’t work nights"];
      if (meta.clinics && meta.clinics.size && code && !meta.clinics.has(code)) return [false, `not qualified for ${code}`];
    }
    return [true, "eligible"];
  }

  private kioskHtml(board: J): string {
    const pretty = prettyDate(board.date);
    const labels: Array<[string, string]> = [["day", "Day"], ["midshift", "Mid"], ["night", "Night"]];
    const cols = labels.map(([key, label]) => {
      const rows: J[] = board.levels[key] ?? [];
      const items = rows.map((r) =>
        `<li><b>${htmlEscape(r.code ?? "")}</b> ${htmlEscape(r.name ?? "")}` +
        (r.covering_for ? ` <span class="cov">↺ ${htmlEscape(r.covering_for)}</span>` : "") + "</li>").join("") || '<li class="none">—</li>';
      return `<section><h2>${label}</h2><ul>${items}</ul></section>`;
    });
    const openN = board.open.length;
    let openHtml = "";
    if (openN) {
      const items = board.open.slice(0, 8).map((c: J) =>
        `<li>${htmlEscape(c.date ?? "")} · ${htmlEscape(c.code || "?")} (${htmlEscape(c.shift_type ?? "")}) — ${htmlEscape(c.name ?? "")}</li>`).join("");
      openHtml = `<div class="open"><h2>⚠ Needs coverage (${openN})</h2><ul>${items}</ul></div>`;
    }
    return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>On today — ${htmlEscape(pretty)}</title>
<style>
  body { margin:0; font-family: system-ui, sans-serif; background:#0f141b; color:#e6eaf0; }
  header { padding:24px 32px; border-bottom:1px solid #2a3441; }
  header h1 { margin:0; font-size:2.2rem; }
  header .d { color:#93a0b2; font-size:1.3rem; }
  .board { display:flex; gap:24px; padding:24px 32px; flex-wrap:wrap; }
  section { flex:1; min-width:240px; }
  section h2 { font-size:1.4rem; color:#7aa2ff; border-bottom:2px solid #2a3441; padding-bottom:6px; }
  ul { list-style:none; padding:0; margin:0; }
  li { font-size:1.5rem; padding:8px 0; border-bottom:1px solid #1b232e; }
  li b { color:#fff; }
  .none { color:#5b6675; }
  .cov { color:#34d399; font-size:1rem; }
  .open { margin:0 32px 32px; padding:16px 24px; background:#3a1d1d; border-radius:12px; }
  .open h2 { color:#f87171; margin:0 0 8px; }
  .open li { border-bottom:1px solid #4a2a2a; }
</style></head><body>
<header><h1>On today</h1><div class="d">${htmlEscape(pretty)}</div></header>
<div class="board">${cols.join("")}</div>
${openHtml}
</body></html>`;
  }

  // ------------------------------------------------------------------ routes
  private defineRoutes(): void {
    const A = this.requireAuth, C = this.requireCap;

    // ---- auth ----
    this.post("/api/login", (c) => {
      const b = c.json();
      if (typeof b.username !== "string" || typeof b.password !== "string") throw detail(422, "username and password are required");
      const key = (b.username || "").trim().toLowerCase();
      const retry = this.throttle.retryAfter(key);
      if (retry) {
        this.audit.log(b.username, "login_locked", { retry_after: retry });
        throw detail(429, `too many attempts — try again in ${Math.floor(retry / 60) + 1} min`, { "Retry-After": String(retry) });
      }
      const user = this.accounts.authenticate(b.username, b.password);
      if (!user) {
        const locked = this.throttle.recordFailure(key);
        this.audit.log(b.username, "login_failed", { locked: Boolean(locked) });
        throw detail(401, "invalid credentials");
      }
      if (user.totp_enabled) {
        if (!b.otp) throw detail(401, "otp_required");
        if (!this.accounts.verifyTotpCode(user, b.otp)) {
          this.throttle.recordFailure(key);
          this.audit.log(user.username, "login_failed", { reason: "bad_otp" });
          throw detail(401, "invalid authentication code");
        }
      }
      this.throttle.reset(key);
      this.audit.log(user.username, "login");
      return this.jsonResponse({ authenticated: true, user: publicView(user) }, 200,
        { "set-cookie": this.cookieHeader(this.makeSession(user.username), SESSION_MAX_AGE) });
    });

    this.post("/api/reset-password", (c) => {
      const p = c.json();
      const username = String(p.username || "").trim();
      const code = p.code || "";
      const newPassword = p.new_password || "";
      try { this.accounts.redeemReset(username, code, newPassword); }
      catch (e) { if (e instanceof KeyError || e instanceof ValueError) throw detail(400, "invalid or expired reset code"); throw e; }
      this.throttle.reset(username.toLowerCase());
      this.audit.log(username, "password_reset_redeemed");
      return { ok: true };
    });

    this.post("/api/logout", () => this.jsonResponse({ authenticated: false }, 200, { "set-cookie": this.cookieHeader("", 0) }));

    this.get("/api/me", (c) => {
      const user = this.currentUser(c.req);
      return user ? { authenticated: true, user: publicView(user) } : { authenticated: false };
    });

    this.post("/api/me/2fa/begin", (c) => { const u = A(c); const info = this.accounts.beginTotp(u.username); this.audit.log(u.username, "2fa_enroll_begin"); return info; });
    this.post("/api/me/2fa/enable", (c) => {
      const u = A(c); const p = c.json();
      try { this.accounts.enableTotp(u.username, p.otp ?? ""); }
      catch (e) { if (e instanceof KeyError || e instanceof ValueError) throw detail(400, e.message); throw e; }
      this.audit.log(u.username, "2fa_enabled");
      return { ok: true, totp_enabled: true };
    });
    this.post("/api/me/2fa/disable", (c) => {
      const u = A(c); const p = c.json();
      if (!this.accounts.authenticate(u.username, p.password ?? "")) throw detail(403, "current password required");
      this.accounts.disableTotp(u.username);
      this.audit.log(u.username, "2fa_disabled");
      return { ok: true, totp_enabled: false };
    });

    // ---- schedule ----
    this.get("/api/schedule", (c) => { A(c); return this.store.getSchedule() ?? { empty: true }; });

    this.get("/api/people", (c) => {
      A(c);
      const base = this.icsBase(c);
      return this.store.peopleWithTokens().map((p) => {
        const url = `${base}/calendar/${p.token}.ics`;
        return {
          name: p.name, shift_count: p.shift_count, ics_url: url,
          webcal_url: url.replace("http://", "webcal://").replace("https://", "webcal://"),
          feed_url: `${base}/feed/${p.token}.atom`,
        };
      });
    });

    this.post("/api/schedule/upload", (c) => {
      const user = C("upload")(c);
      const file = c.form?.files.file;
      if (!file) throw detail(422, "file is required");
      if (!/\.(xlsx|xlsm)$/i.test(file.name)) throw detail(400, "please upload an .xlsx file");
      const sheet = c.form?.fields.sheet || null;
      let result: J;
      try { result = this.store.ingest(file.bytes, sheet); }
      catch (exc) { throw detail(400, `could not parse: ${(exc as Error).message}`); }
      this.audit.log(user.username, "upload_schedule", { sheet: result.parsed_sheet ?? null, file: file.name });
      return {
        parsed_sheet: result.parsed_sheet ?? null, available_sheets: result.available_sheets ?? [],
        people: (result.people ?? []).filter((p: J) => p.name).length,
      };
    });

    this.get("/api/roster", (c) => { A(c); return { staff: this.roster.list(), placeholder: this.roster.isPlaceholder() }; });
    this.post("/api/roster", (c) => {
      const user = C("manage_roster")(c);
      const staff = c.json().staff;
      if (!Array.isArray(staff)) throw detail(400, "staff must be a list");
      const saved = this.roster.replace(staff);
      this.audit.log(user.username, "roster_update", { people: saved.length });
      return { staff: saved, placeholder: this.roster.isPlaceholder() };
    });

    this.get("/api/codes", (c) => { A(c); return { locations: LOCATIONS, statuses: STATUS, clinics: [...CLINIC_CODES].sort(cmpStr) }; });

    this.post("/api/schedule/create", (c) => {
      const user = C("upload")(c);
      const p = c.json();
      const title = String(p.title || "New schedule").trim();
      const { start, end } = p;
      if (!(start && end)) throw detail(400, "start and end dates are required");
      const result = this.store.createSchedule(title, start, end, p.assignments || {});
      const n = result.people.filter((x: J) => x.shifts.length).length;
      this.audit.log(user.username, "create_schedule", { title, people: n });
      return { title, people: n };
    });

    this.get("/api/archive", (c) => { A(c); return this.store.listArchive(); });
    this.get("/api/archive/view", (c) => {
      A(c);
      const period = c.query.get("period");
      if (period === null) throw detail(422, "period is required");
      const data = this.store.getArchived(period);
      if (data === null) throw detail(404, "no such archived period");
      return data;
    });
    this.get("/api/archive/diff", (c) => {
      A(c);
      const a = c.query.get("a"), b = c.query.get("b");
      if (a === null || b === null) throw detail(422, "a and b are required");
      const old = this.store.getArchived(a), neu = this.store.getArchived(b);
      if (old === null || neu === null) throw detail(404, "no such archived period");
      return { a, b, ...diffSchedules(old, neu) };
    });
    this.get("/api/schedule/last-diff", (c) => { C("upload")(c); return this.store.lastDiff() ?? { people: {}, summary: null }; });
    this.post("/api/archive/activate", (c) => {
      const user = C("upload")(c);
      const period = c.json().period;
      const data = this.store.activateArchived(period || "");
      if (data === null) throw detail(404, "no such archived period");
      this.audit.log(user.username, "activate_archived", { period });
      return { ok: true, parsed_sheet: data.parsed_sheet ?? null };
    });

    this.get("/api/capabilities", (c) => { A(c); return { capabilities: CAPABILITIES, presets: CAPABILITY_PRESETS }; });

    this.get("/api/vacations", (c) => { A(c); return this.store.listVacations(); });
    this.post("/api/vacations/decide", (c) => {
      const user = C("manage_coverage")(c);
      const p = c.json();
      const { person, date, status } = p;
      if (!(person && date)) throw detail(400, "person and date are required");
      let result: J;
      try { result = this.store.setVacation(person, date, status); }
      catch (e) { if (e instanceof ValueError) throw detail(400, e.message); throw e; }
      this.audit.log(user.username, "decide_vacation", { person, date, status });
      return result;
    });

    this.get("/api/coverage/forecast", (c) => {
      C("manage_coverage")(c);
      const schedule = this.store.getSchedule() ?? { people: [] };
      return runForecast(schedule, this.today(), null, this.roster.engineQuals());
    });

    this.get("/api/holidays", (c) => { A(c); return this.store.listHolidays(); });
    this.post("/api/holidays", (c) => {
      const user = C("manage_coverage")(c);
      const p = c.json();
      if (!p.date) throw detail(400, "date is required");
      let result: J;
      try { result = this.store.addHoliday(p.date, get(p, "label", "")); }
      catch (e) { if (e instanceof ValueError) throw detail(400, e.message); throw e; }
      this.audit.log(user.username, "add_holiday", result);
      return result;
    });
    this.add("DELETE", "/api/holidays/:date", (c) => {
      const user = C("manage_coverage")(c);
      this.store.removeHoliday(c.params.date);
      this.audit.log(user.username, "remove_holiday", { date: c.params.date });
      return { ok: true };
    });

    this.get("/api/schedule/issues", (c) => {
      A(c);
      const schedule = this.store.getSchedule();
      if (!schedule) return { issues: [], summary: summarize([]) };
      const issues = this.issuesFor(schedule);
      return { issues, summary: summarize(issues) };
    });

    this.post("/api/schedule/generate", (c) => {
      const user = C("generate_schedule")(c);
      const p = c.json();
      const { start, end } = p;
      if (!(start && end)) throw detail(400, "start and end dates are required");
      const quals = this.roster.quals();
      if (!Object.keys(quals).length) throw detail(400, "no staff roster to generate from");
      if (!isValidIso(start) || !isValidIso(end)) throw new HttpError(500, "Internal Server Error");
      const draft = generateDraft(start, end, quals, {
        prefs: this.store.listPrefs(), stats: this.store.aggregatedStats(),
        unavailable: this.store.approvedVacations(), debt: this.store.fairnessDebt(),
      });
      this.audit.log(user.username, "generate_draft", { start, end, people: draft.report.people });
      return draft;
    });

    this.post("/api/schedule/reparse", (c) => {
      C("upload")(c);
      const sheet = c.json().sheet;
      if (!sheet) throw detail(400, "sheet is required");
      try { return { parsed_sheet: this.store.reparse(sheet).parsed_sheet ?? null }; }
      catch (e) { if (e instanceof FileNotFound) throw detail(400, "no workbook uploaded yet"); throw e; }
    });

    // ---- coverage ----
    this.get("/api/coverage/callouts", (c) => { A(c); return this.store.listCallouts(); });
    this.get("/api/coverage/stats", (c) => { this.requireOversight(c); return this.store.aggregatedStats(); });
    this.get("/api/coverage/leaderboard", (c) => { C("view_leaderboard")(c); return this.store.leaderboard(); });
    this.get("/api/coverage/settings", (c) => { A(c); return { fairness_weight: this.store.getFairnessWeight() }; });
    this.post("/api/coverage/settings", (c) => {
      const user = C("tune_scoring")(c);
      const p = c.json();
      if (!("fairness_weight" in p)) throw detail(400, "fairness_weight is required");
      let w: number;
      try { w = this.store.setFairnessWeight(p.fairness_weight); }
      catch (e) { if (e instanceof ValueError || e instanceof TypeError) throw detail(400, "fairness_weight must be 0..1"); throw e; }
      this.audit.log(user.username, "tune_scoring", { fairness_weight: w });
      return { fairness_weight: w };
    });
    this.post("/api/coverage/propose", (c) => { C("manage_coverage")(c); return this.propose(...this.coverageTarget(c.json())); });
    this.post("/api/coverage/sick", (c) => {
      const user = C("manage_coverage")(c);
      const p = c.json();
      const [name, date, shiftType] = this.coverageTarget(p);
      this.store.markSick(name, date, shiftType, get(p, "code", null), get(p, "reason", "out sick"));
      this.audit.log(user.username, "mark_sick", { name, date, shift: shiftType });
      return this.propose(name, date, shiftType);
    });
    this.post("/api/coverage/assign", (c) => {
      const user = C("manage_coverage")(c);
      const p = c.json();
      const [name, date, shiftType] = this.coverageTarget(p);
      const coveredBy = p.covered_by;
      if (!coveredBy) throw detail(400, "covered_by is required");
      this.store.assignCover(name, date, shiftType, coveredBy);
      this.audit.log(user.username, "assign_cover", { name, date, shift: shiftType, covered_by: coveredBy });
      return { ok: true, covered_by: coveredBy };
    });
    this.post("/api/coverage/assign-cascade", (c) => {
      const user = C("manage_coverage")(c);
      const p = c.json();
      const [name, date, shiftType] = this.coverageTarget(p);
      const { mover, backfill } = p;
      const frm = p.from || {};
      if (!(mover && backfill && frm.shift_type)) throw detail(400, "mover, backfill and from are required");
      this.store.assignCascade(name, date, shiftType, mover, frm.code ?? null, frm.shift_type, backfill);
      this.audit.log(user.username, "assign_cascade", { name, date, shift: shiftType, mover, backfill });
      return { ok: true, mover, backfill };
    });
    this.post("/api/coverage/apply-chain", (c) => {
      const user = C("manage_coverage")(c);
      const p = c.json();
      const [name, date, shiftType] = this.coverageTarget(p);
      const { steps, backfill } = p;
      if (!(steps && steps.length) || !backfill) throw detail(400, "steps and backfill are required");
      this.store.applyChain(name, date, shiftType, steps, backfill);
      this.audit.log(user.username, "apply_chain", { name, date, shift: shiftType, depth: steps.length, backfill });
      return { ok: true };
    });
    this.post("/api/coverage/clear", (c) => {
      const user = C("manage_coverage")(c);
      const [name, date, shiftType] = this.coverageTarget(c.json());
      this.store.clearCallout(name, date, shiftType);
      this.audit.log(user.username, "clear_callout", { name, date, shift: shiftType });
      return { ok: true };
    });
    this.post("/api/coverage/unassign", (c) => {
      const user = C("manage_coverage")(c);
      const [name, date, shiftType] = this.coverageTarget(c.json());
      const undone = this.store.unassignCover(name, date, shiftType);
      this.audit.log(user.username, "unassign_cover", { name, date, shift: shiftType, undone });
      return { ok: true, reopened: undone };
    });

    // ---- self-service ----
    this.post("/api/me/callout", (c) => {
      const user = A(c); const person = this.ownPerson(user);
      const p = c.json();
      const { date, shift_type } = p;
      if (!(date && shift_type)) throw detail(400, "date and shift_type are required");
      this.store.markSick(person, date, shift_type, get(p, "code", null), "out (self-reported)");
      this.audit.log(user.username, "self_callout", { person, date, shift: shift_type });
      return { ok: true };
    });
    this.post("/api/me/callout/clear", (c) => {
      const user = A(c); const person = this.ownPerson(user);
      const { date, shift_type } = c.json();
      if (!(date && shift_type)) throw detail(400, "date and shift_type are required");
      this.store.clearCallout(person, date, shift_type);
      return { ok: true };
    });
    this.get("/api/me/changes", (c) => {
      const user = A(c); const person = this.ownPerson(user);
      return this.audit.forPerson(person).map((e) => ({ ts: e.ts, action: e.action, summary: this.describeChange(person, e) }));
    });
    this.get("/api/availability", (c) => { A(c); return this.store.listOffers(); });
    this.post("/api/me/offer", (c) => {
      const user = A(c); const person = this.ownPerson(user);
      const p = c.json();
      if (!p.date) throw detail(400, "date is required");
      this.store.addOffer(person, p.date, get(p, "note", ""));
      this.audit.log(user.username, "offer_cover", { person, date: p.date });
      return { ok: true };
    });
    this.post("/api/me/offer/remove", (c) => {
      const user = A(c); const person = this.ownPerson(user);
      const p = c.json();
      if (!p.date) throw detail(400, "date is required");
      this.store.removeOffer(person, p.date);
      return { ok: true };
    });
    this.post("/api/me/contact", (c) => {
      const user = A(c); const person = this.ownPerson(user);
      const contact = c.json().contact;
      if (!Array.isArray(contact)) throw detail(400, "contact must be a list of lines");
      this.store.setContact(person, contact);
      this.audit.log(user.username, "edit_contact", { person });
      return { ok: true };
    });
    this.post("/api/contact", (c) => {
      C("manage_coverage")(c);
      const { person, contact } = c.json();
      if (!person || !Array.isArray(contact)) throw detail(400, "person and contact[] are required");
      this.store.setContact(person, contact);
      return { ok: true };
    });
    this.get("/api/me/prefs", (c) => { const u = A(c); return this.store.getPrefs(this.ownPerson(u)); });
    this.post("/api/me/prefs", (c) => {
      const user = A(c); const person = this.ownPerson(user);
      const saved = this.store.setPrefs(person, c.json());
      this.audit.log(user.username, "set_prefs", { person });
      return saved;
    });

    // ---- open shifts + claims ----
    this.get("/api/open-shifts", (c) => {
      const user = A(c);
      const person = user.person;
      const today = this.today();
      const out: J[] = [];
      for (const co of this.store.listCallouts()) {
        if (co.covered_by) continue;
        let daysUntil: number | null;
        try { if (!isValidIso(co.date)) throw new Error("x"); daysUntil = daysBetween(co.date, today); } catch { daysUntil = null; }
        const urgency = daysUntil !== null && daysUntil < 0 ? "past"
          : daysUntil !== null && daysUntil <= 2 ? "urgent" : daysUntil !== null && daysUntil <= 6 ? "soon" : "later";
        const row: J = {
          name: co.name, date: co.date, shift_type: co.shift_type, code: co.code ?? null, reason: co.reason ?? null,
          created_at: co.created_at ?? null, days_until: daysUntil, urgency,
          claimers: this.store.claimsFor(co.name, co.date, co.shift_type),
        };
        if (person) {
          const [ok, why] = this.eligibleToCover(person, co);
          row.eligible = ok && person !== co.name;
          row.eligibility = why;
          row.claimed_by_me = row.claimers.includes(person);
        }
        out.push(row);
      }
      out.sort((a, b) => ((a.days_until ?? 9999) - (b.days_until ?? 9999)) || cmpStr(a.name, b.name));
      return out;
    });
    this.post("/api/me/claim", (c) => {
      const user = A(c); const person = this.ownPerson(user);
      const [name, date, shiftType] = this.coverageTarget(c.json());
      this.store.addClaim(person, name, date, shiftType);
      this.audit.log(user.username, "claim_shift", { claimer: person, name, date, shift: shiftType });
      return { ok: true };
    });
    this.post("/api/me/claim/remove", (c) => {
      const user = A(c); const person = this.ownPerson(user);
      const [name, date, shiftType] = this.coverageTarget(c.json());
      this.store.removeClaim(person, name, date, shiftType);
      return { ok: true };
    });
    this.post("/api/coverage/approve-claim", (c) => {
      const user = C("manage_coverage")(c);
      const p = c.json();
      const [name, date, shiftType] = this.coverageTarget(p);
      const claimer = p.claimer;
      if (!claimer) throw detail(400, "claimer is required");
      this.store.assignCover(name, date, shiftType, claimer);
      this.store.removeClaim(claimer, name, date, shiftType);
      this.audit.log(user.username, "approve_claim", { name, date, shift: shiftType, claimer });
      return { ok: true, covered_by: claimer };
    });

    this.post("/api/coverage/simulate", (c) => {
      C("manage_coverage")(c);
      const [name, date, shiftType] = this.coverageTarget(c.json());
      const proposal = this.propose(name, date, shiftType);
      const issues = this.issuesFor(this.store.getSchedule() ?? {});
      return { proposal, issues, summary: summarize(issues) };
    });

    // ---- swaps ----
    this.get("/api/swaps", (c) => { A(c); return this.store.listSwaps(); });
    this.post("/api/me/swap", (c) => {
      const user = A(c); const person = this.ownPerson(user);
      const p = c.json();
      const need = ["a_date", "a_type", "b_person", "b_date", "b_type"];
      if (!need.every((k) => p[k])) throw detail(400, `required: ${need.join(", ")}`);
      const sw = this.store.proposeSwap(person, p.a_date, p.a_type, p.b_person, p.b_date, p.b_type);
      this.audit.log(user.username, "propose_swap", { id: sw.id, with: p.b_person });
      return sw;
    });
    this.post("/api/me/swap/accept", (c) => {
      const user = A(c); const person = this.ownPerson(user);
      const p = c.json();
      const target = this.store.listSwaps().find((s) => s.id === p.id);
      if (!target) throw detail(404, "no such swap");
      if (target.b_person !== person) throw detail(403, "only the other party can accept");
      const updated = this.store.setSwapStatus(target.id, "accepted");
      this.audit.log(user.username, "accept_swap", { id: target.id });
      return updated;
    });
    this.post("/api/swaps/decide", (c) => {
      const user = C("manage_swaps")(c);
      const { id: swapId, decision } = c.json();
      if (decision !== "approved" && decision !== "rejected") throw detail(400, "decision must be approved|rejected");
      const updated = this.store.setSwapStatus(swapId, decision);
      if (!updated) throw detail(404, "no such swap");
      this.audit.log(user.username, "decide_swap", { id: swapId, decision });
      return updated;
    });

    // ---- templates ----
    this.get("/api/templates", (c) => { C("generate_schedule")(c); return this.store.listTemplates(); });
    this.post("/api/templates", (c) => {
      C("generate_schedule")(c);
      const p = c.json();
      const name = String(p.name || "").trim();
      if (!name) throw detail(400, "name is required");
      return this.store.saveTemplate(name, p.weekday_levels || {});
    });
    this.add("DELETE", "/api/templates/:name", (c) => { C("generate_schedule")(c); this.store.deleteTemplate(c.params.name); return { ok: true }; });

    // ---- exports ----
    const attach = (name: string) => /^[\x20-\x7e]*$/.test(name)
      ? `attachment; filename="${name}"` : `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
    this.get("/api/export/schedule.csv", (c) => {
      C("export")(c);
      return new Response(scheduleCsv(this.store.getSchedule() ?? {}), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="schedule.csv"' } });
    });
    this.get("/api/export/person/:name.csv", (c) => {
      A(c);
      const text = personCsv(this.store.getSchedule() ?? {}, c.params.name);
      if (text === null) throw detail(404, "no such person");
      return new Response(text, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": attach(`${c.params.name}.csv`) } });
    });

    // ---- users ----
    this.get("/api/users", (c) => { C("manage_users")(c); return this.accounts.list().map(publicView); });
    this.post("/api/users", (c) => {
      const user = C("manage_users")(c);
      const p = c.json();
      let created: J;
      try { created = this.accounts.create(get(p, "username", ""), get(p, "password", ""), get(p, "role", "member"), get(p, "person", null), p.capabilities || []); }
      catch (e) { if (e instanceof ValueError) throw detail(400, e.message); throw e; }
      this.audit.log(user.username, "user_create", { username: created.username, role: created.role });
      return publicView(created);
    });
    this.add("PATCH", "/api/users/:username", (c) => {
      const user = C("manage_users")(c);
      const p = c.json();
      let updated: J;
      try {
        updated = this.accounts.update(c.params.username, {
          role: p.role ?? null, hasPerson: "person" in p, person: p.person ?? null,
          capabilities: p.capabilities ?? null, password: p.password ?? null,
        });
      } catch (e) {
        if (e instanceof KeyError) throw detail(404, "no such user");
        if (e instanceof ValueError) throw detail(400, e.message);
        throw e;
      }
      this.audit.log(user.username, "user_update", {
        username: c.params.username, fields: Object.keys(p).filter((k) => k !== "password"), password_reset: Boolean(p.password),
      });
      return publicView(updated);
    });
    this.post("/api/users/:username/reset-code", (c) => {
      const user = C("manage_users")(c);
      let code: string;
      try { code = this.accounts.issueResetCode(c.params.username); }
      catch (e) { if (e instanceof KeyError) throw detail(404, "no such user"); throw e; }
      this.audit.log(user.username, "issue_reset_code", { username: c.params.username });
      return { username: c.params.username, code, expires_hours: 24 };
    });
    this.add("DELETE", "/api/users/:username", (c) => {
      const user = C("manage_users")(c);
      try { this.accounts.delete(c.params.username); }
      catch (e) {
        if (e instanceof KeyError) throw detail(404, "no such user");
        if (e instanceof ValueError) throw detail(400, e.message);
        throw e;
      }
      this.audit.log(user.username, "user_delete", { username: c.params.username });
      return { ok: true };
    });

    // ---- audit + api tokens ----
    this.get("/api/audit", (c) => {
      this.requireOversight(c);
      const raw = c.query.get("limit");
      let limit = 200;
      if (raw !== null) { try { limit = pyInt(raw); } catch { throw detail(422, "limit must be an integer"); } }
      return this.audit.tail(Math.min(Math.max(limit, 1), 1000));
    });
    this.get("/api/tokens", (c) => { C("manage_users")(c); return this.apiTokens.list(); });
    this.post("/api/tokens", (c) => {
      const user = C("manage_users")(c);
      const p = c.json();
      const [record, secret] = this.apiTokens.create(get(p, "name", "agent"), p.capabilities || ["automate"]);
      this.audit.log(user.username, "token_create", { name: record.name, caps: record.capabilities });
      return { ...record, token: secret };
    });
    this.add("DELETE", "/api/tokens/:id", (c) => {
      const user = C("manage_users")(c);
      this.apiTokens.revoke(c.params.id);
      this.audit.log(user.username, "token_revoke", { id: c.params.id });
      return { ok: true };
    });

    // ---- backup / restore ----
    this.get("/api/backup", (c) => {
      const user = C("manage_users")(c);
      const data = makeBackup(this.files);
      this.audit.log(user.username, "backup_download", { bytes: data.length });
      return new Response(data, { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${backupFilename(this.now())}"` } });
    });
    this.post("/api/restore", (c) => {
      const user = C("manage_users")(c);
      const file = c.form?.files.file;
      if (!file) throw detail(422, "file is required");
      if (!/\.zip$/i.test(file.name)) throw detail(400, "please upload a .zip backup");
      let result: J;
      try { result = restoreBackup(this.files, file.bytes); }
      catch (e) { if (e instanceof ValueError) throw detail(400, e.message); throw e; }
      // The env-configured admin is always valid, whatever the backup carried.
      this.accounts.bootstrap();
      this.audit.log(user.username, "backup_restore", result);
      return { ...result, note: "restored; accounts, calendar tokens, schedule history and the activity log are loaded" };
    });

    // ---- automation (push-based on a Worker; see automation.ts) ----
    this.get("/api/automation/status", (c) => { C("automate")(c); return this.automation.status(); });
    this.get("/api/automation/spreadsheets", (c) => { C("automate")(c); return this.automation.listSpreadsheets(); });
    this.post("/api/automation/ingest-latest", (c) => {
      const user = C("automate")(c);
      const result = this.automation.ingest(null, { sheet: (c.jsonOpt() ?? {}).sheet, actor: user.username });
      this.audit.log(user.username, "auto_ingest", result);
      return result;
    });
    this.post("/api/automation/upload", (c) => {
      const user = C("automate")(c);
      let bytes: Uint8Array | undefined, filename: string | undefined, sheet: string | null = c.query.get("sheet");
      if (c.form) {
        bytes = c.form.files.file?.bytes; filename = c.form.files.file?.name; sheet = c.form.fields.sheet || sheet;
      } else { bytes = c.raw ?? undefined; filename = c.query.get("filename") ?? undefined; }
      if (!bytes || bytes.length === 0) throw detail(400, "send the .xlsx as multipart field 'file' or as the raw request body");
      let result: J;
      try { result = this.automation.ingest(bytes, { sheet, actor: user.username, filename }); }
      catch (exc) { throw detail(400, `could not parse: ${(exc as Error).message}`); }
      this.audit.log(user.username, "auto_ingest", result);
      return result;
    });

    this.post("/claude-mcp", (c) => {
      const user = this.currentUser(c.req);
      if (!user || !hasCap(user, "automate")) throw detail(401, "bearer token with 'automate' required");
      let body: J;
      try { body = JSON.parse(new TextDecoder().decode(c.raw ?? new Uint8Array())); } catch { throw detail(400, "invalid JSON"); }
      const toolAudit = (name: string, args: J) => this.audit.log(user.username, "mcp_tool", { tool: name, args });
      const services = {
        validate: () => {
          const schedule = this.store.getSchedule() ?? {};
          const issues = this.issuesFor(schedule);
          return { issues, summary: summarize(issues), active_sheet: schedule.parsed_sheet ?? null };
        },
        coverage_plan: (n: string, d: string, t: string) => this.propose(n, d, t),
      };
      const one = (m: J) => mcp.handle(m, this.automation, this.store, toolAudit, services, user.username);
      if (Array.isArray(body)) return this.jsonResponse(body.map(one).filter((r) => r !== null));
      const response = one(body);
      if (response === null) return new Response(null, { status: 202 });
      return this.jsonResponse(response);
    });

    // ---- health + ops ----
    this.get("/healthz", () => {
      const schedule = this.store.getRawSchedule();
      return {
        ok: true, version: this.cfg.APP_VERSION, has_schedule: schedule !== null,
        active_sheet: schedule?.parsed_sheet ?? null, uploaded_at: schedule?.uploaded_at ?? null,
        people: ((schedule ?? {}).people ?? []).filter((p: J) => p.name).length,
      };
    });

    this.get("/api/ops", (c) => {
      C("manage_users")(c);
      const schedule = this.store.getRawSchedule() ?? {};
      const accts = this.accounts.list();
      const inv = this.files.inventory().filter((f) => !f.name.startsWith("inbox/"));
      const total = inv.reduce((a, f) => a + f.bytes, 0);
      inv.sort((a, b) => b.bytes - a.bytes);
      return {
        version: this.cfg.APP_VERSION,
        config: {
          timezone: this.cfg.TIMEZONE, public_base_url: this.cfg.PUBLIC_BASE_URL || null,
          session_https_only: this.cfg.SESSION_HTTPS_ONLY, auto_ingest: "off",
          login_max_attempts: this.cfg.LOGIN_MAX_ATTEMPTS, login_lockout_seconds: this.cfg.LOGIN_LOCKOUT_SECONDS,
          using_default_password: this.cfg.USING_DEFAULT_PASSWORD, data_dir: "Cloudflare Durable Object (SQLite)",
        },
        data: { total_bytes: total, files: inv.slice(0, 25) },
        schedule: {
          active_sheet: schedule.parsed_sheet ?? null, uploaded_at: schedule.uploaded_at ?? null,
          people: (schedule.people ?? []).filter((p: J) => p.name).length,
        },
        accounts: {
          total: accts.length, admins: accts.filter((u) => u.role === "admin").length,
          with_2fa: accts.filter((u) => u.totp_enabled).length,
        },
        tokens: this.apiTokens.list().length,
        automation: this.automation.status(),
      };
    });

    // ---- kiosk + feeds ----
    this.get("/api/kiosk-token", (c) => { C("manage_users")(c); const token = this.store.kioskToken(); return { token, url: `${this.icsBase(c)}/kiosk/${token}` }; });
    this.post("/api/kiosk-token/rotate", (c) => {
      const user = C("manage_users")(c);
      const token = this.store.rotateKioskToken();
      this.audit.log(user.username, "kiosk_rotate");
      return { token, url: `${this.icsBase(c)}/kiosk/${token}` };
    });
    this.get("/kiosk/:token", (c) => {
      if (c.params.token !== this.store.kioskToken()) throw detail(404, "unknown display");
      const board = this.store.kioskBoard(this.today());
      return new Response(this.kioskHtml(board), { headers: { "content-type": "text/html; charset=utf-8" } });
    });

    this.get("/feed/:token.atom", (c) => {
      const token = c.params.token;
      const person = this.store.personByToken(token);
      if (person === null) throw detail(404, "unknown feed");
      const name = person.name;
      const entries = this.audit.forPerson(name);
      const updated = entries.length ? entries[0].ts : "1970-01-01T00:00:00+00:00";
      const items = entries.slice(0, 50).map((e, i) => {
        const summary = xmlEscape(this.describeChange(name, e));
        return `<entry><title>${summary}</title><id>urn:fastmodel:change:${xmlEscape(token)}:${xmlEscape(e.ts)}:${i}</id>` +
          `<updated>${xmlEscape(e.ts)}</updated><content type="text">${summary}</content></entry>`;
      });
      const feed = '<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom">' +
        `<title>Schedule updates — ${xmlEscape(name)}</title><id>urn:fastmodel:feed:${xmlEscape(token)}</id>` +
        `<updated>${xmlEscape(updated)}</updated>` + items.join("") + "</feed>";
      return new Response(feed, { headers: { "content-type": "application/atom+xml; charset=utf-8" } });
    });

    this.get("/calendar/:token.ics", (c) => {
      const token = c.params.token;
      const person = this.store.personByToken(token);
      if (person === null) throw detail(404, "unknown calendar");
      const reminder = pyInt(this.store.getPrefs(person.name).reminder_minutes || 0);
      const ics = buildIcs(person.name, person.shifts ?? [], this.cfg.TIMEZONE, reminder, this.now());
      return new Response(ics, { headers: { "content-type": "text/calendar; charset=utf-8", "content-disposition": `inline; filename="${token}.ics"` } });
    });
  }
}

export { pyFloat };
