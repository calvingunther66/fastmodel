/** Port of server/forecast.py — coverage gap / thin-day forecaster. */
import { addDays, isValidIso } from "./definitions";
import { dayState, entriesOn, metaOf, profiles as buildProfiles, qualifiedFor } from "./coverage";
import { DEFAULT_REQUIREMENTS } from "./generator";
import { J, cmpStr } from "./util";

const LEVEL_TO_TYPE: Record<string, string> = { day: "day", mid: "midshift", night: "night" };

function dates(schedule: J): string[] {
  const dr = schedule.date_range ?? {};
  const { start, end } = dr;
  if (!(start && end)) {
    const all = new Set<string>();
    for (const p of schedule.people ?? []) for (const s of p.shifts ?? []) if (s.date) all.add(s.date);
    return [...all].sort(cmpStr);
  }
  if (!isValidIso(start) || !isValidIso(end)) throw new Error("Invalid isoformat string");
  const out: string[] = [];
  let cur = start;
  while (cur <= end) { out.push(cur); cur = addDays(cur, 1); }
  return out;
}

function scheduledCount(schedule: J, date: string, loc: string, stype: string): number {
  let n = 0;
  for (const p of schedule.people ?? []) {
    for (const s of p.shifts ?? []) {
      if (s.date === date && s.category === "location" && String(s.code || "").toUpperCase() === loc &&
        s.shift_type === stype && (s.available ?? true)) n++;
    }
  }
  return n;
}

function freeQualified(schedule: J, date: string, loc: string, stype: string, profs: J, roster: J): number {
  const isNight = stype === "night";
  let n = 0;
  for (const p of schedule.people ?? []) {
    const name = p.name;
    if (!name) continue;
    const [state] = dayState(entriesOn(p, date));
    if (state !== "available" && state !== "free") continue;
    const meta = metaOf(roster, name);
    if (isNight && meta !== null && !(meta.works_nights ?? true)) continue;
    const prof = profs[name] ?? { codes: new Set(), nights: false };
    if (qualifiedFor(loc, prof, meta)) n++;
  }
  return n;
}

export function forecast(schedule: J, today: string, requirements: Array<[string, string, number]> | null = null,
  roster: J = null): J {
  const reqs = requirements ?? DEFAULT_REQUIREMENTS;
  const profs = buildProfiles(schedule);
  const days: J[] = [];
  let gapDays = 0, thinDays = 0;
  for (const date of dates(schedule)) {
    if (date < today) continue;
    const issues: J[] = [];
    for (const [loc, level, need] of reqs) {
      const stype = LEVEL_TO_TYPE[level] ?? "day";
      const have = scheduledCount(schedule, date, loc, stype);
      if (have < need) {
        issues.push({ location: loc, level, severity: "gap", have, need, message: `${loc} ${level}: ${have}/${need} scheduled` });
      } else if (have === need) {
        const backup = freeQualified(schedule, date, loc, stype, profs, roster);
        if (backup === 0) {
          issues.push({ location: loc, level, severity: "thin", have, need, backup: 0,
            message: `${loc} ${level}: met but no qualified backup free` });
        }
      }
    }
    if (!issues.length) continue;
    const risk = issues.some((i) => i.severity === "gap") ? "gap" : "thin";
    if (risk === "gap") gapDays++; else thinDays++;
    days.push({ date, risk, issues });
  }
  return { days, summary: { gap_days: gapDays, thin_days: thinDays, evaluated_from: today } };
}
