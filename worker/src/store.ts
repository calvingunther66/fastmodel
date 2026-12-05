/** Port of server/store.py — schedule persistence, call-outs, swaps, stats, kiosk token. */
import { applyTriageWeeklyAdjustment, decode, isValidIso, pyWeekday, shiftWindow } from "./definitions";
import { applyOverrides, applySwaps, findOpenShift } from "./coverage";
import { diffSchedules } from "./diff";
import type { Files } from "./files";
import { extractRoster } from "./roster_extractor";
import { shiftHours } from "./validate";
import { loadWorkbook } from "./xlsx";
import { J, ValueError, cmpStr, isoNow, pyFloat, pyInt, pyRoundN, tokenHex, tokenUrlsafe } from "./util";

const LEVEL_TO_TYPE: Record<string, string> = { day: "day", mid: "midshift", night: "night" };
const DRAFT_RE = /^[A-Za-z]{1,5}-?\d|\(\d+\)\s*$/;
export const isDraftSheet = (name: string | null | undefined): boolean => DRAFT_RE.test(name ?? "");
const PERIOD_RE = /^\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}$/;

const XLSX = "current.xlsx";
const SCHEDULE = "schedule.json";
const TOKENS = "tokens.json";
const OVERRIDES = "overrides.json";
const CONTACTS = "contacts.json";
const OFFERS = "availability.json";
const STATS = "stats.json";
const SETTINGS = "settings.json";
const PREFS = "prefs.json";
const SWAPS = "swaps.json";
const TEMPLATES = "templates.json";
const VACATIONS = "vacations.json";
const HOLIDAYS = "holidays.json";
const DIFF = "last_diff.json";

const sameCo = (co: J, name: string, date: string, shiftType: string) =>
  co.name === name && co.date === date && co.shift_type === shiftType;

export class ScheduleStore {
  constructor(private files: Files) {}

  // ---- low-level json helpers -------------------------------------------
  private rj(name: string, dflt: J): J {
    const t = this.files.readText(name);
    return t === null ? dflt : JSON.parse(t);
  }
  private wj(name: string, data: J): void { this.files.writeText(name, JSON.stringify(data)); }

  // ---- period archive (M1) ----------------------------------------------
  static periodKey(result: J): string | null {
    const dr = result.date_range ?? {};
    return dr.start && dr.end ? `${dr.start}..${dr.end}` : null;
  }
  private archiveName(period: string | null | undefined): string | null {
    if (!period || !PERIOD_RE.test(period)) return null;
    return `archive/${period}.json`;
  }
  private archive(result: J): void {
    const name = this.archiveName(ScheduleStore.periodKey(result));
    if (name === null) return;
    this.wj(name, result);
  }

  listArchive(): J[] {
    const active = ScheduleStore.periodKey(this.getRawSchedule() ?? {});
    const out: J[] = [];
    for (const name of this.files.list("archive/")) {
      if (!name.endsWith(".json")) continue;
      let data: J;
      try { data = JSON.parse(this.files.readText(name)!); } catch { continue; }
      const stem = name.slice("archive/".length, -".json".length);
      const period = ScheduleStore.periodKey(data) || stem;
      out.push({
        period, parsed_sheet: data.parsed_sheet ?? null, uploaded_at: data.uploaded_at ?? null,
        people: (data.people ?? []).filter((p: J) => p.name).length, active: period === active,
      });
    }
    out.sort((a, b) => cmpStr(b.period, a.period));
    return out;
  }

  private captureDiff(newResult: J): void {
    const period = ScheduleStore.periodKey(newResult);
    const prior = period ? this.getArchived(period) : null;
    if (!prior) return;
    const result = diffSchedules(prior, newResult);
    this.wj(DIFF, { period, at: isoNow(), parsed_sheet: newResult.parsed_sheet ?? null, ...result });
  }

  lastDiff(): J | null { return this.rj(DIFF, null); }

  getArchived(period: string): J | null {
    const name = this.archiveName(period);
    if (name === null) return null;
    const t = this.files.readText(name);
    return t === null ? null : JSON.parse(t);
  }

  activateArchived(period: string): J | null {
    const data = this.getArchived(period);
    if (data === null) return null;
    this.wj(SCHEDULE, data);
    this.ensureTokens(data);
    this.recordWork(data);
    return data;
  }

  // ---- parsing ------------------------------------------------------------
  private parse(sheetName: string | null | undefined): J {
    const bytes = this.files.read(XLSX);
    if (!bytes) throw new Error("no workbook uploaded yet");
    const wb = loadWorkbook(bytes);
    const sheets = wb.sheetnames;
    let ws;
    if (sheetName && sheets.includes(sheetName)) {
      ws = wb.worksheets[sheets.indexOf(sheetName)];
    } else {
      // Auto-pick by (named people, total shifts, not-a-draft, index): highest wins.
      let best: number[] = [-1, -1, -1, -1];
      ws = wb.worksheets[0];
      wb.worksheets.forEach((cand, index) => {
        let named: number, total: number;
        try {
          const parsed = extractRoster(cand);
          named = parsed.people.filter((p: J) => p.name).length;
          total = parsed.people.reduce((a: number, p: J) => a + p.shifts.length, 0);
        } catch { named = total = -1; }
        const score = [named, total, isDraftSheet(cand.title) ? 0 : 1, index];
        for (let i = 0; i < 4; i++) {
          if (score[i] > best[i]) { best = score; ws = cand; break; }
          if (score[i] < best[i]) break;
        }
      });
    }
    const result = extractRoster(ws!) as J;
    result.available_sheets = sheets;
    result.parsed_sheet = ws!.title;
    result.uploaded_at = isoNow();
    return result;
  }

  // ---- public API -----------------------------------------------------------
  ingest(xlsx: Uint8Array, sheetName: string | null = null): J {
    this.files.write(XLSX, xlsx);
    return this.finishParse(sheetName);
  }

  reparse(sheetName: string): J {
    if (!this.files.exists(XLSX)) throw new FileNotFound("no workbook uploaded yet");
    return this.finishParse(sheetName);
  }

  private finishParse(sheetName: string | null): J {
    const result = this.parse(sheetName);
    this.wj(SCHEDULE, result);
    this.ensureTokens(result);
    this.recordWork(result);
    this.captureDiff(result);
    this.archive(result);
    return result;
  }

  /** the raw stored workbook (for the automation tools) */
  workbookBytes(): Uint8Array | null { return this.files.read(XLSX); }

  createSchedule(title: string, start: string, end: string, assignments: J, contacts: J = null): J {
    const people: J[] = [];
    for (const [name, days] of Object.entries<J>(assignments ?? {})) {
      const shifts: J[] = [];
      for (const [date, levels] of Object.entries<J>(days ?? {})) {
        for (const [level, codeIn] of Object.entries<J>(levels ?? {})) {
          const code = String(codeIn ?? "").trim();
          if (!code) continue;
          const st = LEVEL_TO_TYPE[level] ?? "day";
          const info = decode(code);
          const [sT, eT, cross] = shiftWindow(code, st);
          shifts.push({
            date, code, shift_type: st, category: info.category, meaning: info.meaning,
            start: sT, end: eT, crosses_midnight: cross, available: true,
          });
        }
      }
      applyTriageWeeklyAdjustment(shifts);
      shifts.sort((a, b) => cmpStr(a.date, b.date) || cmpStr(a.shift_type, b.shift_type));
      people.push({ name, contact: (contacts ?? {})[name] ?? [], shifts, unavailable: [], notes: [] });
    }
    const result = {
      sheet: title, parsed_sheet: title, available_sheets: [title],
      date_range: { start, end }, uploaded_at: isoNow(), created: true, people, warnings: [],
    };
    this.wj(SCHEDULE, result);
    this.ensureTokens(result);
    this.recordWork(result);
    this.captureDiff(result);
    this.archive(result);
    return result;
  }

  getRawSchedule(): J | null { return this.rj(SCHEDULE, null); }

  getSchedule(): J | null {
    const base = this.rj(SCHEDULE, null);
    if (base === null) return null;
    const sched = applyOverrides(base, this.callouts());
    applySwaps(sched, this.swaps());
    this.applyVacationDecisions(sched);
    const contacts = this.contactsMap();
    if (Object.keys(contacts).length) {
      for (const p of sched.people ?? []) if (p.name in contacts) p.contact = contacts[p.name];
    }
    return sched;
  }

  // ---- contact overrides ------------------------------------------------------
  private contactsMap(): J { return this.rj(CONTACTS, {}); }
  setContact(person: string, lines: string[]): void {
    const c = this.contactsMap();
    c[person] = lines.map((l) => String(l).trim()).filter((l) => l);
    this.wj(CONTACTS, c);
  }

  // ---- availability offers --------------------------------------------------------
  private offers(): J[] { return this.rj(OFFERS, {}).offers ?? []; }
  listOffers(): J[] { return this.offers(); }
  addOffer(person: string, date: string, note = ""): void {
    const offers = this.offers();
    if (!offers.some((o) => o.person === person && o.date === date)) {
      offers.push({ person, date, note });
      this.wj(OFFERS, { offers });
    }
  }
  removeOffer(person: string, date: string): void {
    this.wj(OFFERS, { offers: this.offers().filter((o) => !(o.person === person && o.date === date)) });
  }
  offersForDate(date: string): Set<string> {
    return new Set(this.offers().filter((o) => o.date === date).map((o) => o.person));
  }

  // ---- member availability preferences (B4) ---------------------------------------------
  private prefsMap(): J { return this.rj(PREFS, {}); }
  listPrefs(): J { return this.prefsMap(); }
  getPrefs(person: string): J { return this.prefsMap()[person] ?? {}; }
  setPrefs(person: string, prefs: J): J {
    const nd = new Set<number>();
    for (const d of prefs.no_weekdays || []) {
      if (/^\d+$/.test(String(d)) && pyInt(d) >= 0 && pyInt(d) <= 6) nd.add(pyInt(d));
    }
    const clean = {
      no_weekdays: [...nd].sort((a, b) => a - b),
      prefer_nights: Boolean(prefs.prefer_nights),
      max_consecutive: pyInt(prefs.max_consecutive || 0),
      reminder_minutes: pyInt(prefs.reminder_minutes || 0),
      note: String(prefs.note || "").trim(),
    };
    const data = this.prefsMap();
    data[person] = clean;
    this.wj(PREFS, data);
    return clean;
  }

  // ---- open-shift claims (B1) -----------------------------------------------------
  private claims(): J[] { return this.rj(OVERRIDES, {}).claims ?? []; }
  listClaims(): J[] { return this.claims(); }
  addClaim(claimer: string, name: string, date: string, shiftType: string): void {
    const data = this.rj(OVERRIDES, {});
    const claims: J[] = data.claims ?? [];
    if (!claims.some((c) => c.claimer === claimer && sameCo(c, name, date, shiftType))) {
      claims.push({ claimer, name, date, shift_type: shiftType });
    }
    data.claims = claims;
    this.wj(OVERRIDES, data);
  }
  removeClaim(claimer: string, name: string, date: string, shiftType: string): void {
    const data = this.rj(OVERRIDES, {});
    data.claims = (data.claims ?? []).filter((c: J) => !(c.claimer === claimer && sameCo(c, name, date, shiftType)));
    this.wj(OVERRIDES, data);
  }
  claimsFor(name: string, date: string, shiftType: string): string[] {
    return this.claims().filter((c) => sameCo(c, name, date, shiftType)).map((c) => c.claimer);
  }

  // ---- shift swaps (B3) ---------------------------------------------------------------
  private swaps(): J[] { return this.rj(SWAPS, {}).swaps ?? []; }
  listSwaps(): J[] { return this.swaps(); }
  proposeSwap(aPerson: string, aDate: string, aType: string, bPerson: string, bDate: string, bType: string): J {
    const sw = {
      id: tokenHex(6), status: "proposed", a_person: aPerson, a_date: aDate, a_type: aType,
      b_person: bPerson, b_date: bDate, b_type: bType,
    };
    const swaps = this.swaps();
    swaps.push(sw);
    this.wj(SWAPS, { swaps });
    return sw;
  }
  setSwapStatus(swapId: string, status: string): J | null {
    const swaps = this.swaps();
    let found: J | null = null;
    for (const sw of swaps) if (sw.id === swapId) { sw.status = status; found = sw; break; }
    this.wj(SWAPS, { swaps });
    return found;
  }

  // ---- vacation approvals (H1) -------------------------------------------------------------
  private static vacKey = (person: string, date: string) => `${person}|${date}`;
  private vacations(): J { return this.rj(VACATIONS, {}); }
  private static isVacation = (s: J) => String(s.code || "").toUpperCase() === "V";
  private static vacationStatus(shift: J, decision: string | null | undefined): string {
    if (decision === "approved" || decision === "denied") return decision;
    return shift.approved ? "approved" : "pending";
  }
  private applyVacationDecisions(sched: J): void {
    const decisions = this.vacations();
    for (const p of sched.people ?? []) {
      for (const s of p.shifts ?? []) {
        if (!ScheduleStore.isVacation(s)) continue;
        const status = ScheduleStore.vacationStatus(s, decisions[ScheduleStore.vacKey(p.name, s.date)]);
        s.vacation_status = status;
        s.approved = status === "approved";
      }
    }
  }
  listVacations(): J[] {
    const sched = this.getRawSchedule() ?? {};
    const decisions = this.vacations();
    const out: J[] = [];
    for (const p of sched.people ?? []) {
      const name = p.name;
      if (!name) continue;
      for (const s of p.shifts ?? []) {
        if (!ScheduleStore.isVacation(s)) continue;
        const decision = decisions[ScheduleStore.vacKey(name, s.date)];
        out.push({
          person: name, date: s.date, from_workbook: Boolean(s.approved),
          decision: decision ?? null, status: ScheduleStore.vacationStatus(s, decision),
        });
      }
    }
    out.sort((a, b) => cmpStr(a.date, b.date) || cmpStr(a.person, b.person));
    return out;
  }
  setVacation(person: string, date: string, status: string): J {
    const data = this.vacations();
    const key = ScheduleStore.vacKey(person, date);
    if (status === "pending") delete data[key];
    else if (status === "approved" || status === "denied") data[key] = status;
    else throw new ValueError("status must be approved|denied|pending");
    this.wj(VACATIONS, data);
    return { person, date, status };
  }
  approvedVacations(): Record<string, Set<string>> {
    const out: Record<string, Set<string>> = {};
    for (const v of this.listVacations()) {
      if (v.status === "approved") (out[v.person.toUpperCase()] ??= new Set()).add(v.date);
    }
    return out;
  }

  // ---- holiday registry (H3) -----------------------------------------------------------------
  private holidays(): J { return this.rj(HOLIDAYS, {}); }
  listHolidays(): J[] {
    return Object.entries<string>(this.holidays()).sort((a, b) => cmpStr(a[0], b[0])).map(([date, label]) => ({ date, label }));
  }
  holidayDates(): Set<string> { return new Set(Object.keys(this.holidays())); }
  addHoliday(date: string, label = ""): J {
    if (typeof date !== "string" || !isValidIso(date)) throw new ValueError("date must be YYYY-MM-DD");
    const data = this.holidays();
    data[date] = String(label || "").trim();
    this.wj(HOLIDAYS, data);
    return { date, label: data[date] };
  }
  removeHoliday(date: string): void {
    const data = this.holidays();
    delete data[date];
    this.wj(HOLIDAYS, data);
  }

  // ---- builder templates (C3) ------------------------------------------------------------------
  listTemplates(): J { return this.rj(TEMPLATES, {}); }
  saveTemplate(name: string, weekdayLevels: J): J {
    const data = this.listTemplates();
    data[name] = weekdayLevels;
    this.wj(TEMPLATES, data);
    return { [name]: weekdayLevels };
  }
  deleteTemplate(name: string): void {
    const data = this.listTemplates();
    delete data[name];
    this.wj(TEMPLATES, data);
  }

  // ---- adaptive stats --------------------------------------------------------------------------------
  private statsData(): J { return this.rj(STATS, { work_by_period: {}, covers: {} }); }

  private recordWork(result: J): void {
    const dr = result.date_range ?? {};
    const period = `${dr.start ?? null}..${dr.end ?? null}`.replace(/null/g, "None");
    const counts: J = {};
    for (const p of result.people ?? []) {
      const name = p.name;
      if (!name) continue;
      const byCode: J = {}, byType: J = {};
      let total = 0;
      for (const s of p.shifts) {
        if (s.category === "location") {
          const code = String(s.code).toUpperCase();
          byCode[code] = (byCode[code] ?? 0) + 1;
          byType[s.shift_type] = (byType[s.shift_type] ?? 0) + 1;
          total += 1;
        }
      }
      if (total) counts[name] = { by_code: byCode, by_type: byType, total };
    }
    const stats = this.statsData();
    (stats.work_by_period ??= {})[period] = counts;
    this.wj(STATS, stats);
  }

  private bumpCover(person: string, code: string | null | undefined, shiftType: string): void {
    const stats = this.statsData();
    const covers = (stats.covers ??= {});
    const c = (covers[person] ??= { count: 0, by_code: {}, by_type: {} });
    c.count += 1;
    if (code) c.by_code[code.toUpperCase()] = (c.by_code[code.toUpperCase()] ?? 0) + 1;
    if (shiftType) c.by_type[shiftType] = (c.by_type[shiftType] ?? 0) + 1;
    this.wj(STATS, stats);
  }

  private unbumpCover(person: string, code: string | null | undefined, shiftType: string): void {
    const stats = this.statsData();
    const c = (stats.covers ?? {})[person];
    if (!c) return;
    c.count = Math.max(0, (c.count ?? 0) - 1);
    if (code && code.toUpperCase() in (c.by_code ?? {})) c.by_code[code.toUpperCase()] = Math.max(0, c.by_code[code.toUpperCase()] - 1);
    if (shiftType && shiftType in (c.by_type ?? {})) c.by_type[shiftType] = Math.max(0, c.by_type[shiftType] - 1);
    this.wj(STATS, stats);
  }

  aggregatedStats(): J {
    const stats = this.statsData();
    const work: J = {};
    for (const counts of Object.values<J>(stats.work_by_period ?? {})) {
      for (const [name, c] of Object.entries<J>(counts)) {
        const w = (work[name] ??= { by_code: {}, by_type: {}, total: 0 });
        for (const [k, v] of Object.entries<number>(c.by_code)) w.by_code[k] = (w.by_code[k] ?? 0) + v;
        for (const [k, v] of Object.entries<number>(c.by_type)) w.by_type[k] = (w.by_type[k] ?? 0) + v;
        w.total += c.total;
      }
    }
    return { work, covers: stats.covers ?? {}, periods: Object.keys(stats.work_by_period ?? {}).length };
  }

  private equity(): J {
    const sched = this.getRawSchedule() ?? {};
    const holidayDates = this.holidayDates();
    const out: J = {};
    for (const p of sched.people ?? []) {
      const name = p.name;
      if (!name) continue;
      let nights = 0, weekends = 0, holidays = 0, holidaysWorked = 0, hours = 0.0;
      for (const s of p.shifts ?? []) {
        if (String(s.code || "").toUpperCase() === "H") holidays += 1;
        if (s.category !== "location") continue;
        hours += shiftHours(s);
        if (s.shift_type === "night") nights += 1;
        if (holidayDates.has(s.date)) holidaysWorked += 1;
        if (typeof s.date === "string" && isValidIso(s.date) && pyWeekday(s.date) >= 5) weekends += 1;
      }
      out[name] = { nights, weekends, holidays, holidays_worked: holidaysWorked, hours: pyRoundN(hours, 1) };
    }
    return out;
  }

  fairnessDebt(): Record<string, number> {
    const agg = this.aggregatedStats();
    const equity = this.equity();
    const names = new Set([...Object.keys(agg.work), ...Object.keys(equity)]);
    const out: Record<string, number> = {};
    for (const n of names) {
      const nights = agg.work[n]?.by_type?.night ?? 0;
      const eq = equity[n] ?? {};
      const debt = nights + (eq.weekends ?? 0) + (eq.holidays_worked ?? 0);
      if (debt) out[n.toUpperCase()] = debt;
    }
    return out;
  }

  periodTrend(): J[] {
    const out: J[] = [];
    for (const [period, counts] of Object.entries<J>(this.statsData().work_by_period ?? {})) {
      out.push({
        period, shifts: Object.values<J>(counts).reduce((a, c) => a + (c.total ?? 0), 0),
        people: Object.keys(counts).length,
      });
    }
    out.sort((a, b) => cmpStr(a.period, b.period));
    return out;
  }

  leaderboard(): J {
    const agg = this.aggregatedStats();
    const { covers, work } = agg;
    const equity = this.equity();
    const debt = this.fairnessDebt();
    const names = new Set<string>([...Object.keys(covers), ...Object.keys(work)]);
    for (const p of (this.getRawSchedule() ?? {}).people ?? []) if (p.name) names.add(p.name);
    const rows: J[] = [];
    for (const n of [...names].sort(cmpStr)) {
      const c = covers[n] ?? {}, w = work[n] ?? {}, eq = equity[n] ?? {};
      rows.push({
        name: n, covers: c.count ?? 0, covers_by_type: c.by_type ?? {}, covers_by_code: c.by_code ?? {},
        worked_total: w.total ?? 0, worked_by_code: w.by_code ?? {},
        nights: eq.nights ?? 0, weekends: eq.weekends ?? 0, holidays: eq.holidays ?? 0,
        holidays_worked: eq.holidays_worked ?? 0, hours: eq.hours ?? 0.0, debt: debt[n.toUpperCase()] ?? 0,
      });
    }
    rows.sort((a, b) => (b.covers - a.covers) || (b.worked_total - a.worked_total) || cmpStr(a.name, b.name));
    return { periods: agg.periods, people: rows, trend: this.periodTrend() };
  }

  // ---- tunable settings -------------------------------------------------------------------------------------
  private settings(): J { return this.rj(SETTINGS, {}); }
  getFairnessWeight(): number {
    try {
      const v = pyFloat(this.settings().fairness_weight ?? 0.5);
      return Math.max(0.0, Math.min(1.0, v));
    } catch { return 0.5; }
  }
  setFairnessWeight(value: J): number {
    const w = Math.max(0.0, Math.min(1.0, pyFloat(value)));
    const s = this.settings();
    s.fairness_weight = w;
    this.wj(SETTINGS, s);
    return w;
  }

  // ---- kiosk display token (J2) ---------------------------------------------------------------------------------
  kioskToken(): string {
    const s = this.settings();
    let tok = s.kiosk_token;
    if (!tok) { tok = tokenUrlsafe(12); s.kiosk_token = tok; this.wj(SETTINGS, s); }
    return tok;
  }
  rotateKioskToken(): string {
    const s = this.settings();
    s.kiosk_token = tokenUrlsafe(12);
    this.wj(SETTINGS, s);
    return s.kiosk_token;
  }
  kioskBoard(date: string): J {
    const sched = this.getSchedule() ?? { people: [] };
    const levels: Record<string, J[]> = { day: [], midshift: [], night: [] };
    for (const p of sched.people ?? []) {
      for (const s of p.shifts ?? []) {
        if (s.date === date && s.category === "location" && (s.available ?? true)) {
          (levels[s.shift_type] ??= []).push({ name: p.name, code: s.code, covering_for: s.covering_for ?? null });
        }
      }
    }
    for (const v of Object.values(levels)) v.sort((a, b) => cmpStr(a.code || "", b.code || "") || cmpStr(a.name || "", b.name || ""));
    const open = this.callouts().filter((c) => !c.covered_by && (c.date ?? "") >= date);
    open.sort((a, b) => cmpStr(a.date ?? "", b.date ?? "") || cmpStr(a.name ?? "", b.name ?? ""));
    return { date, levels, open };
  }

  // ---- call-out overrides ----------------------------------------------------------------------------------------------
  private callouts(): J[] { return this.rj(OVERRIDES, {}).callouts ?? []; }
  /** Python rewrites overrides.json as {"callouts": [...]} — note: that drops claims. */
  private saveCallouts(callouts: J[]): void { this.wj(OVERRIDES, { callouts }); }
  listCallouts(): J[] { return this.callouts(); }

  markSick(name: string, date: string, shiftType: string, code: string | null = null, reason = "out sick"): void {
    const callouts = this.callouts();
    if (!callouts.some((c) => sameCo(c, name, date, shiftType))) {
      callouts.push({ name, date, shift_type: shiftType, code, reason, covered_by: null, created_at: isoNow() });
      this.saveCallouts(callouts);
    }
  }

  assignCover(name: string, date: string, shiftType: string, coveredBy: string, code: string | null = null): void {
    const callouts = this.callouts();
    let found = false;
    for (const c of callouts) {
      if (sameCo(c, name, date, shiftType)) {
        c.covered_by = coveredBy;
        code = code || c.code;
        found = true;
        break;
      }
    }
    if (!found) callouts.push({ name, date, shift_type: shiftType, code, reason: "out sick", covered_by: coveredBy });
    this.saveCallouts(callouts);
    if (code === null || code === undefined) {
      const shift = findOpenShift(this.getRawSchedule() ?? {}, name, date, shiftType);
      code = shift?.code ?? null;
    }
    this.bumpCover(coveredBy, code, shiftType);
  }

  assignCascade(name: string, date: string, shiftType: string, mover: string, fromCode: string | null,
    fromType: string, backfill: string): void {
    this.assignCover(name, date, shiftType, mover);
    this.markSick(mover, date, fromType, fromCode, `moved to cover ${name}`);
    this.assignCover(mover, date, fromType, backfill, fromCode);
  }

  unassignCover(name: string, date: string, shiftType: string): boolean {
    const callouts = this.callouts();
    for (const c of callouts) {
      if (sameCo(c, name, date, shiftType) && c.covered_by) {
        const prev = c.covered_by;
        c.covered_by = null;
        this.saveCallouts(callouts);
        this.unbumpCover(prev, c.code, shiftType);
        return true;
      }
    }
    return false;
  }

  applyChain(name: string, date: string, shiftType: string, steps: J[], backfill: string): void {
    if (!steps.length) return;
    this.assignCover(name, date, shiftType, steps[0].mover, steps[0].onto_code ?? null);
    steps.forEach((st, i) => {
      const frm = st.from;
      const filler = i + 1 < steps.length ? steps[i + 1].mover : backfill;
      this.markSick(st.mover, date, frm.shift_type, frm.code ?? null, `moved to cover ${st.onto_code || "shift"}`);
      this.assignCover(st.mover, date, frm.shift_type, filler, frm.code ?? null);
    });
  }

  clearCallout(name: string, date: string, shiftType: string): void {
    const removed = this.callouts().filter((c) => sameCo(c, name, date, shiftType));
    this.saveCallouts(this.callouts().filter((c) => !sameCo(c, name, date, shiftType)));
    for (const c of removed) if (c.covered_by) this.unbumpCover(c.covered_by, c.code, shiftType);
  }

  // ---- calendar tokens ------------------------------------------------------------------------------------------------------
  private tokens(): J { return this.rj(TOKENS, {}); }
  private ensureTokens(schedule: J): void {
    const tokens = this.tokens();
    let changed = false;
    for (const person of schedule.people ?? []) {
      const name = person.name;
      if (name && !(name in tokens)) { tokens[name] = tokenUrlsafe(16); changed = true; }
    }
    if (changed) this.wj(TOKENS, tokens);
  }
  peopleWithTokens(): J[] {
    const schedule = this.getSchedule() ?? {};
    const tokens = this.tokens();
    const out: J[] = [];
    for (const person of schedule.people ?? []) {
      if (!person.name) continue;
      out.push({ name: person.name, token: tokens[person.name] ?? null, shift_count: (person.shifts ?? []).length });
    }
    return out;
  }
  personByToken(token: string): J | null {
    const tokens = this.tokens();
    const name = Object.keys(tokens).find((n) => tokens[n] === token);
    if (!name) return null;
    const schedule = this.getSchedule() ?? {};
    for (const person of schedule.people ?? []) if (person.name === name) return person;
    return { name, shifts: [] };
  }
}

export class FileNotFound extends Error {}
