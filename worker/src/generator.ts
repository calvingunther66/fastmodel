/** Port of server/generator.py — assisted, fairness-aware schedule generator. */
import { addDays, isValidIso, pyWeekday } from "./definitions";
import { J, cmpStr, daysBetween } from "./util";

export const DEFAULT_REQUIREMENTS: Array<[string, string, number]> = [
  ["BC", "day", 1], ["BC", "night", 1], ["HC", "day", 1], ["HC", "night", 1],
];
export const WEEKDAY_CLINICS = ["CNV", "VLJ", "MOS", "RB", "ENC"];

export function dateRange(start: string, end: string): string[] {
  if (!isValidIso(start) || !isValidIso(end)) throw new Error("Invalid isoformat string");
  const out: string[] = [];
  let cur = start;
  while (cur <= end) { out.push(cur); cur = addDays(cur, 1); }
  return out;
}

function historyLoad(stats: J): Record<string, number> {
  const load: Record<string, number> = {};
  for (const [name, c] of Object.entries<J>(stats?.work ?? {})) load[name.toUpperCase()] = c.total ?? 0;
  return load;
}

/** str.title() */
const pyTitle = (s: string) => s.toLowerCase().replace(/\p{L}+/gu, (w) => w[0].toUpperCase() + w.slice(1));

export function generate(start: string, end: string, rosterQuals: J, opts: {
  prefs?: J; stats?: J; requirements?: Array<[string, string, number]> | null;
  unavailable?: Record<string, Set<string>> | null; debt?: Record<string, number> | null;
} = {}): J {
  const prefs = opts.prefs ?? {};
  const reqs = opts.requirements && opts.requirements.length ? opts.requirements : DEFAULT_REQUIREMENTS;
  const unavailable = opts.unavailable ?? {};
  const debt = opts.debt ?? {};
  const dates = dateRange(start, end);

  const load = historyLoad(opts.stats);
  const people = Object.keys(rosterQuals);
  for (const n of people) {
    if (!(n in load)) load[n] = 0;
    load[n] += debt[n.toUpperCase()] ?? 0;
  }

  const assignments: Record<string, Record<string, Record<string, string>>> = {};
  const lastDay: Record<string, string> = {};
  const unfilled: J[] = [];

  const prefsFor = (name: string): J => {
    const a = prefs[name]; if (a && Object.keys(a).length) return a;
    const b = prefs[pyTitle(name)]; if (b && Object.keys(b).length) return b;
    return {};
  };

  const eligible = (name: string, loc: string, level: string, date: string, assignedToday: Set<string>): boolean => {
    const meta = rosterQuals[name];
    if (assignedToday.has(name)) return false;
    if (unavailable[name.toUpperCase()]?.has(date)) return false;
    if (meta.clinics && meta.clinics.size && !meta.clinics.has(loc)) return false;
    if (level === "night" && !(meta.works_nights ?? true)) return false;
    const wd = pyWeekday(date);
    if (new Set(prefsFor(name).no_weekdays ?? []).has(wd)) return false;
    return true;
  };

  const pick = (loc: string, level: string, date: string, assignedToday: Set<string>): string | null => {
    const cands = people.filter((n) => eligible(n, loc, level, date, assignedToday));
    if (!cands.length) return null;
    const score = (n: string): [number, number, string] => {
      const meta = rosterQuals[n];
      const pr = prefsFor(n);
      let s = -load[n] * 10;
      if (lastDay[n] && daysBetween(date, lastDay[n]) <= 1) s -= 5;
      if (level === "night" && pr.prefer_nights) s += 8;
      if (meta.employment === "per_diem") s += 2;
      return [s, -load[n], n];
    };
    let best = cands[0], bestScore = score(best);
    for (const n of cands.slice(1)) {
      const sc = score(n);
      if (sc[0] > bestScore[0] || (sc[0] === bestScore[0] && (sc[1] > bestScore[1] ||
        (sc[1] === bestScore[1] && cmpStr(sc[2], bestScore[2]) > 0)))) { best = n; bestScore = sc; }
    }
    return best;
  };

  const assign = (name: string, date: string, level: string, code: string) => {
    ((assignments[name] ??= {})[date] ??= {})[level] = code;
    load[name] += 1;
    lastDay[name] = date;
  };

  for (const date of dates) {
    const assignedToday = new Set<string>();
    for (const [loc, level, count] of reqs) {
      for (let i = 0; i < count; i++) {
        const who = pick(loc, level, date, assignedToday);
        if (who === null) { unfilled.push({ date, location: loc, level }); continue; }
        assign(who, date, level, loc);
        assignedToday.add(who);
      }
    }
    if (pyWeekday(date) < 5) {
      for (const loc of WEEKDAY_CLINICS) {
        const who = pick(loc, "day", date, assignedToday);
        if (who !== null) { assign(who, date, "day", loc); assignedToday.add(who); }
      }
    }
  }

  let assigned = 0;
  for (const days of Object.values(assignments)) for (const d of Object.values(days)) assigned += Object.keys(d).length;
  return { assignments, report: { people: Object.keys(assignments).length, days: dates.length, assigned, unfilled } };
}
