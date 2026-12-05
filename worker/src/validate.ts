/** Port of server/validate.py — schedule validator + fatigue checks. */
import { canonicalCode, isValidIso, parseIso, pyWeekday } from "./definitions";
import { J, cmpStr, pyFixed, pyRoundN } from "./util";

const IGNORED_UNKNOWN = new Set(["*", "UL"]);
const MAX_CONSECUTIVE_DAYS = 6;
const MIN_REST_HOURS = 10;
const MAX_HOURS_PER_7 = 60;

function issue(severity: string, kind: string, message: string, person: string | null = null,
  date: string | null = null, shiftType: string | null = null): J {
  return { severity, kind, message, person, date, shift_type: shiftType };
}

function toMinutes(hhmm: string | null | undefined): number | null {
  if (!hhmm || !hhmm.includes(":")) return null;
  const parts = hhmm.split(":");
  if (parts.length !== 2) return null;
  const h = Number(parts[0]), m = Number(parts[1]);
  if (!/^\s*-?\d+\s*$/.test(parts[0]) || !/^\s*-?\d+\s*$/.test(parts[1])) return null;
  return h * 60 + m;
}

export function shiftHours(s: J): number {
  const start = toMinutes(s.start), end = toMinutes(s.end);
  if (start === null || end === null) return 0.0;
  let span = end - start;
  if (s.crosses_midnight || span <= 0) span += 24 * 60;
  return pyRoundN(span / 60.0, 2);
}

/** minutes since the epoch, for a shift's start (null when untimed / bad date) */
function startMin(s: J): number | null {
  const mins = toMinutes(s.start);
  if (mins === null) return null;
  if (typeof s.date !== "string" || !isValidIso(s.date)) return null;
  return Math.round(parseIso(s.date).getTime() / 60000) + mins;
}

function endMin(s: J): number | null {
  const st = startMin(s);
  if (st === null) return null;
  return st + shiftHours(s) * 60;
}

const metaOf = (roster: J, name: string): J | null =>
  !roster || Object.keys(roster).length === 0 ? null : (roster[(name ?? "").toUpperCase()] ?? null);

export function validateSchedule(schedule: J, roster: J = null, prefs: J = null,
  minimums: Array<[string, string, number]> | null = null): J[] {
  if (!schedule || Object.keys(schedule).length === 0) return [];
  const issues: J[] = [];
  const mins = minimums ?? [];
  prefs = prefs ?? {};
  const coverage = new Map<string, number>();

  for (const p of schedule.people ?? []) {
    const name = p.name;
    if (!name) continue;
    const meta = metaOf(roster, name);
    const worked = (p.shifts ?? []).filter((s: J) => s.category === "location");

    const seen = new Map<string, string>();
    for (const s of worked) {
      const key = `${s.date}\u0000${s.shift_type}`;
      if (seen.has(key)) {
        issues.push(issue("error", "double_booked",
          `${name} is double-booked on ${s.date} (${s.shift_type}): ${seen.get(key)} and ${s.code ?? null}`,
          name, s.date, s.shift_type));
      } else seen.set(key, s.code);
    }

    for (const s of p.shifts ?? []) {
      const code = canonicalCode(s.code || "");
      if (s.category === "unknown" && !IGNORED_UNKNOWN.has(String(s.code || "").trim())) {
        issues.push(issue("warning", "unknown_code",
          `${name} has an unrecognised code “${s.code ?? null}” on ${s.date}`, name, s.date, s.shift_type ?? null));
      }
      if (s.category !== "location") continue;
      const ck = `${s.date}\u0000${code}\u0000${s.shift_type}`;
      coverage.set(ck, (coverage.get(ck) ?? 0) + 1);
      if (meta !== null && meta.clinics && meta.clinics.size && !meta.clinics.has(code)) {
        issues.push(issue("error", "unqualified",
          `${name} is assigned ${code} on ${s.date} but isn’t qualified for it`, name, s.date, s.shift_type));
      }
      if (s.shift_type === "night" && meta !== null && !(meta.works_nights ?? true)) {
        issues.push(issue("error", "no_nights",
          `${name} is on a night shift on ${s.date} but is marked no-nights`, name, s.date, "night"));
      }
      const noDays = new Set((prefs[name]?.no_weekdays) ?? []);
      if (noDays.size && isValidIso(s.date)) {
        if (noDays.has(pyWeekday(s.date))) {
          issues.push(issue("info", "pref_conflict",
            `${name} is scheduled on ${s.date}, a weekday they asked to avoid`, name, s.date, s.shift_type));
        }
      }
    }
    issues.push(...fatigueIssues(name, worked));
  }

  const dates = new Set<string>();
  for (const p of schedule.people ?? []) for (const s of p.shifts ?? []) if (s.date) dates.add(s.date);
  for (const date of [...dates].sort(cmpStr)) {
    for (const [loc, st, need] of mins) {
      const have = coverage.get(`${date}\u0000${loc}\u0000${st}`) ?? 0;
      if (have < need) {
        issues.push(issue("warning", "understaffed", `${date}: ${loc} ${st} has ${have} of ${need} required`, null, date, st));
      }
    }
  }
  return issues;
}

function dayNum(d: string): number {
  return Math.round(parseIso(d).getTime() / 86400000);
}

function fatigueIssues(name: string, worked: J[]): J[] {
  const out: J[] = [];
  const byDate = new Map<string, J[]>();
  for (const s of worked) {
    if (!byDate.has(s.date)) byDate.set(s.date, []);
    byDate.get(s.date)!.push(s);
  }
  const workDates = [...byDate.keys()].sort(cmpStr);

  let run = 0;
  let prev: number | null = null;
  for (const d of workDates) {
    if (!isValidIso(d)) continue;
    const cur = dayNum(d);
    run = prev !== null && cur - prev === 1 ? run + 1 : 1;
    if (run === MAX_CONSECUTIVE_DAYS + 1) {
      out.push(issue("warning", "consecutive", `${name} works ${run}+ days in a row ending ${d}`, name, d));
    }
    prev = cur;
  }

  const timed = worked.filter((s) => startMin(s) !== null).sort((a, b) => startMin(a)! - startMin(b)!);
  for (let i = 0; i + 1 < timed.length; i++) {
    const a = timed[i], b = timed[i + 1];
    const endA = endMin(a), startB = startMin(b);
    if (endA === null || startB === null) continue;
    const rest = (startB - endA) / 60.0;
    if (rest >= 0 && rest < MIN_REST_HOURS) {
      out.push(issue("warning", "short_rest",
        `${name} has only ${pyFixed(rest, 0)}h rest before ${b.date} (${b.shift_type}) after a ${a.shift_type} shift`,
        name, b.date, b.shift_type));
    }
  }

  if (workDates.length) {
    const hoursByDate = new Map<string, number>();
    for (const [d, ss] of byDate) hoursByDate.set(d, ss.reduce((a, s) => a + shiftHours(s), 0));
    const ds = workDates.filter(isValidIso);
    for (const anchorStr of ds) {
      const anchor = dayNum(anchorStr);
      let window = 0;
      for (const [d, h] of hoursByDate) {
        if (isValidIso(d)) {
          const diff = anchor - dayNum(d);
          if (diff >= 0 && diff < 7) window += h;
        }
      }
      if (window > MAX_HOURS_PER_7) {
        out.push(issue("info", "weekly_hours",
          `${name} works ${pyFixed(window, 0)}h in the 7 days ending ${anchorStr}`, name, anchorStr));
        break;
      }
    }
  }
  return out;
}

export function summarize(issues: J[]): J {
  const out: J = { error: 0, warning: 0, info: 0, total: issues.length };
  for (const i of issues) out[i.severity] = (out[i.severity] ?? 0) + 1;
  return out;
}
