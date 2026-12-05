/** Port of server/coverage.py — the cover-suggestion engine. */
import { canonicalCode, decode, shiftWindow } from "./definitions";
import { J, cmpStr, deepCopy, pyFixed, pyRound } from "./util";

const OFF_STATUS = new Set(["V", "H", "R", "BDAY", "NO", "E", "NRP", "JD"]);
const AVAILABLE_STATUS = new Set(["A", "OK"]);
const OFF_REASON: Record<string, string> = {
  V: "on vacation", H: "on holiday", R: "requested off", BDAY: "birthday off",
  NO: "unavailable", E: "at education", NRP: "at the NRP course", JD: "on jury duty",
};

const upper = (s: J): string => String(s ?? "").toUpperCase();

export function profiles(schedule: J): Record<string, { codes: Set<string>; nights: boolean }> {
  const prof: J = {};
  for (const p of schedule.people ?? []) {
    const name = p.name;
    if (!name) continue;
    const codes = new Set<string>();
    let nights = false;
    for (const s of p.shifts) {
      if (s.category === "location") {
        codes.add(canonicalCode(s.code));
        if (s.shift_type === "night") nights = true;
      }
    }
    prof[name] = { codes, nights };
  }
  return prof;
}

export const entriesOn = (person: J, date: string): J[] => person.shifts.filter((s: J) => s.date === date);

export function dayState(entries: J[]): [string, J] {
  const working = entries.filter((s) => s.category === "location");
  if (working.length) return ["working", working[0]];
  for (const s of entries) {
    if (s.category === "status" && OFF_STATUS.has(upper(s.code))) return ["off", upper(s.code)];
  }
  const available = entries.some((s) => s.category === "status" && AVAILABLE_STATUS.has(upper(s.code)));
  return [available ? "available" : "free", null];
}

export function findOpenShift(schedule: J, name: string, date: string, shiftType: string): J | null {
  for (const p of schedule.people ?? []) {
    if (p.name !== name) continue;
    for (const s of p.shifts) if (s.date === date && s.shift_type === shiftType) return s;
  }
  return null;
}

function coverAverage(schedule: J, stats: J): number {
  const covers = stats?.covers ?? {};
  const names = (schedule.people ?? []).filter((p: J) => p.name).map((p: J) => p.name);
  if (!names.length) return 0.0;
  return names.reduce((a: number, n: string) => a + (covers[n]?.count ?? 0), 0) / names.length;
}

function adaptiveBonus(cand: string, openCode: string, shiftType: string, stats: J, coverAvg: number,
  reasons: string[], fairnessWeight = 0.5): [number, string] {
  if (!stats || (typeof stats === "object" && Object.keys(stats).length === 0)) return [0, ""];
  const compMult = (1.0 - fairnessWeight) * 2.0;
  const fairMult = fairnessWeight * 2.0;
  let bonus = 0;
  const work = stats.work?.[cand] ?? {};
  const covers = stats.covers?.[cand] ?? {};

  const workedLoc = work.by_code?.[openCode] ?? 0;
  if (workedLoc) {
    bonus += pyRound(Math.min(15, workedLoc * 2) * compMult);
    reasons.push(`works ${openCode} regularly (${workedLoc}× on record)`);
  }
  if (shiftType === "night") {
    const nights = work.by_type?.night ?? 0;
    if (nights) {
      bonus += pyRound(Math.min(10, nights) * compMult);
      reasons.push(`works nights regularly (${nights}× on record)`);
    }
  }
  const coveredLoc = covers.by_code?.[openCode] ?? 0;
  if (coveredLoc) {
    bonus += pyRound(Math.min(8, coveredLoc * 2) * compMult);
    reasons.push(`has covered ${openCode} before (${coveredLoc}×)`);
  }

  const stepped = covers.count ?? 0;
  const delta = coverAvg - stepped;
  const fair = Math.max(-30, Math.min(30, pyRound(delta * 6 * fairMult)));
  bonus += fair;
  let phrase: string;
  if (coverAvg <= 0) phrase = "";
  else if (stepped === 0) {
    phrase = "hasn’t been asked to cover yet — fair to give them a turn.";
    reasons.push("hasn’t covered yet — balancing the load");
  } else if (delta > 0.5) {
    phrase = `has covered less than average (${stepped} vs ${pyFixed(coverAvg, 1)}) — fair to ask.`;
    reasons.push(`covers below team average (${stepped} vs ${pyFixed(coverAvg, 1)})`);
  } else if (delta < -0.5) {
    phrase = `has already stepped up a lot (${stepped}×) — easing their load.`;
    reasons.push(`already covered ${stepped}× — easing their load`);
  } else phrase = "";
  return [bonus, phrase];
}

export function metaOf(roster: J, name: string | null | undefined): J | null {
  if (!roster || (typeof roster === "object" && Object.keys(roster).length === 0)) return null;
  return roster[(name ?? "").toUpperCase()] ?? null;
}

export function qualifiedFor(openCode: string, prof: J, meta: J): boolean {
  if (!openCode) return false;
  openCode = canonicalCode(openCode);
  if (meta !== null && meta.clinics && meta.clinics.size) return meta.clinics.has(openCode);
  return prof.codes.has(openCode);
}

const NO_PROF = () => ({ codes: new Set<string>(), nights: false });

function sortScoreName(arr: J[], key = "name"): J[] {
  return arr.sort((a, b) => (b.score - a.score) || cmpStr(a[key], b[key]));
}

function freeCandidates(schedule: J, date: string, code: string | null, shiftType: string, exclude: Set<string>,
  profs: J, offered: Set<string> = new Set(), stats: J = null, coverAvg = 0.0, fairnessWeight = 0.5,
  roster: J = null): J[] {
  const openCode = upper(code);
  const meaning = code ? decode(code).meaning : null;
  const isNight = shiftType === "night";
  const out: J[] = [];
  for (const p of schedule.people ?? []) {
    const cand = p.name;
    if (!cand || exclude.has(cand)) continue;
    const prof = profs[cand] ?? NO_PROF();
    const meta = metaOf(roster, cand);
    if (isNight && meta !== null && !(meta.works_nights ?? true)) continue;
    const [state] = dayState(entriesOn(p, date));
    if (state !== "available" && state !== "free") continue;
    const qualified = qualifiedFor(openCode, prof, meta);
    const reasons: string[] = [];
    let score = 0;
    if (offered.has(cand)) { score += 30; reasons.push("offered to cover this day"); }
    if (state === "available") { score += 50; reasons.push("on the Available / on-call pool that day"); }
    else { score += 20; reasons.push("nothing scheduled that day"); }
    const rosterQual = meta !== null && meta.clinics && meta.clinics.size > 0;
    if (qualified) {
      score += 25;
      reasons.push(rosterQual ? `qualified for ${meaning || openCode}` : `has worked ${meaning || openCode} before`);
    } else if (openCode) {
      reasons.push(rosterQual ? `not qualified for ${meaning || openCode}` : `no record of working ${meaning || openCode}`);
    }
    if (isNight) {
      const nightOk = meta !== null ? (meta.works_nights ?? true) : prof.nights;
      if (nightOk) { score += 10; reasons.push("works night shifts"); }
      else if (meta === null) { score -= 5; reasons.push("no record of night shifts"); }
    }
    if (meta !== null && meta.employment === "per_diem") { score += 5; reasons.push("per-diem (flex pool)"); }
    const [bonus, fairness] = adaptiveBonus(cand, openCode, shiftType, stats, coverAvg, reasons, fairnessWeight);
    score += bonus;

    const avail = state === "available" ? "on the on-call pool" : (offered.has(cand) ? "offered to cover that day" : "free that day");
    const loc = meaning || openCode;
    let comp: string;
    if (rosterQual) comp = qualified ? `is qualified for ${loc}` : `is not qualified for ${loc}`;
    else comp = qualified ? `has worked ${loc} before` : `hasn’t worked ${loc} before`;
    let explanation = `${cand} is ${avail} and ${comp}.`;
    if (fairness) explanation += ` ${cand} ${fairness}`;
    out.push({ name: cand, contact: p.contact ?? [], status: state, qualified, score, explanation, reasons });
  }
  return sortScoreName(out);
}

function moveCandidates(schedule: J, date: string, code: string | null, shiftType: string, exclude: Set<string>,
  profs: J, stats: J = null, coverAvg = 0.0, fairnessWeight = 0.5, roster: J = null): J[] {
  const openCode = upper(code);
  const meaning = code ? decode(code).meaning : null;
  const isNight = shiftType === "night";
  const out: J[] = [];
  for (const p of schedule.people ?? []) {
    const cand = p.name;
    if (!cand || exclude.has(cand)) continue;
    const prof = profs[cand] ?? NO_PROF();
    const meta = metaOf(roster, cand);
    if (isNight && meta !== null && !(meta.works_nights ?? true)) continue;
    const [state, detail] = dayState(entriesOn(p, date));
    if (state !== "working") continue;
    if (!qualifiedFor(openCode, prof, meta)) continue;
    const curCode = upper(detail.code ?? "");
    const curType = detail.shift_type;
    const curMeaning = detail.meaning || detail.code;
    let score = 25;
    const reasons = [`qualified for ${meaning || openCode}`, `currently on ${curMeaning} (${curType})`];
    if ((curType === "day" || curType === "midshift") && curCode !== "BC" && curCode !== "HC") {
      score += 10;
      reasons.push("current assignment looks reassignable");
    }
    const [bonus, fairness] = adaptiveBonus(cand, openCode, shiftType, stats, coverAvg, reasons, fairnessWeight);
    score += bonus;
    let explanation = `${cand} is qualified for ${meaning || openCode} and currently on ${curMeaning} (${curType}), which can be reassigned.`;
    if (fairness) explanation += ` ${cand} ${fairness}`;
    out.push({
      name: cand, contact: p.contact ?? [], currently: `${curMeaning} (${curType})`,
      from: { code: detail.code, shift_type: curType, meaning: curMeaning },
      score, explanation, reasons,
    });
  }
  return sortScoreName(out);
}

function unavailableQualified(schedule: J, date: string, code: string | null, _shiftType: string, exclude: Set<string>,
  profs: J, roster: J): J[] {
  const openCode = upper(code);
  const out: J[] = [];
  for (const p of schedule.people ?? []) {
    const cand = p.name;
    if (!cand || exclude.has(cand)) continue;
    const [state, detail] = dayState(entriesOn(p, date));
    if (state !== "off") continue;
    const prof = profs[cand] ?? NO_PROF();
    const meta = metaOf(roster, cand);
    if (!qualifiedFor(openCode, prof, meta)) continue;
    const reason = OFF_REASON[upper(detail)] ?? "off that day";
    out.push({ name: cand, contact: p.contact ?? [], off_code: detail, reason });
  }
  return out.sort((a, b) => cmpStr(a.name, b.name));
}

function cascades(schedule: J, sickName: string, date: string, openCode: string, openType: string, moves: J[],
  profs: J, stats: J = null, coverAvg = 0.0, fairnessWeight = 0.5, roster: J = null): J[] {
  const openMeaning = openCode ? decode(openCode).meaning : openCode;
  const out: J[] = [];
  for (const m of moves) {
    const frm = m.from;
    const backfills = freeCandidates(schedule, date, frm.code, frm.shift_type, new Set([sickName, m.name]),
      profs, new Set(), stats, coverAvg, fairnessWeight, roster);
    if (!backfills.length) continue;
    const best = backfills[0];
    out.push({
      mover: m.name, from: frm,
      open: { code: openCode, shift_type: openType, meaning: openMeaning },
      backfill: best.name, backfill_contact: best.contact, backfill_reasons: best.reasons,
      summary: `Move ${m.name} from ${frm.meaning} (${frm.shift_type}) to cover ${openMeaning} (${openType}); ` +
        `backfill ${frm.meaning} (${frm.shift_type}) with ${best.name}.`,
      score: m.score + best.score,
    });
  }
  return out.sort((a, b) => (b.score - a.score) || cmpStr(a.mover, b.mover));
}

function deepCascades(schedule: J, sickName: string, date: string, openCodeIn: string, openType: string, profs: J,
  stats: J = null, coverAvg = 0.0, fairnessWeight = 0.5, roster: J = null, maxDepth = 3, beam = 2): J[] {
  const openCode = upper(openCodeIn);
  const label = (code: string | null | undefined, st: string) =>
    `${code ? decode(code).meaning : (code || "?")} (${st})`;

  function fill(needCode: string, needType: string, exclude: Set<string>, depth: number): J[] {
    const plans: J[] = [];
    const frees = freeCandidates(schedule, date, needCode, needType, exclude, profs, new Set(), stats,
      coverAvg, fairnessWeight, roster).filter((f) => f.qualified);
    if (frees.length) plans.push({ ops: [], backfill: frees[0].name, score: frees[0].score });
    if (depth > 0) {
      for (const m of moveCandidates(schedule, date, needCode, needType, exclude, profs, stats, coverAvg,
        fairnessWeight, roster).slice(0, beam)) {
        const frm = m.from;
        const subs = fill(upper(frm.code ?? ""), frm.shift_type, new Set([...exclude, m.name]), depth - 1).slice(0, beam);
        for (const sub of subs) {
          const op = { mover: m.name, from: frm, onto_code: needCode, onto_type: needType, contact: m.contact ?? [] };
          plans.push({ ops: [op, ...sub.ops], backfill: sub.backfill, score: m.score + sub.score });
        }
      }
    }
    plans.sort((a, b) => b.score - a.score);
    return plans.slice(0, beam);
  }

  const chains: J[] = [];
  for (const plan of fill(openCode, openType, new Set([sickName]), maxDepth)) {
    if (plan.ops.length < 2) continue;
    const steps = plan.ops;
    const parts = steps.map((st: J) => `move ${st.mover} → ${label(st.onto_code, st.onto_type)}`);
    const last = steps[steps.length - 1];
    parts.push(`backfill ${label(last.from.code, last.from.shift_type)} with ${plan.backfill}`);
    chains.push({ steps, backfill: plan.backfill, summary: parts.join("; ") + ".", score: plan.score });
  }
  return chains.sort((a, b) => b.score - a.score);
}

export function propose(schedule: J, name: string, date: string, shiftType: string,
  offered: Set<string> = new Set(), stats: J = null, fairnessWeight = 0.5, roster: J = null): J {
  const openShift = findOpenShift(schedule, name, date, shiftType);
  const openCode: string = openShift?.code || "";
  const openMeaning = openShift?.meaning ?? null;

  const profs = profiles(schedule);
  const coverAvg = coverAverage(schedule, stats);
  const exclude = new Set([name]);
  const free = freeCandidates(schedule, date, openCode, shiftType, exclude, profs, offered, stats, coverAvg, fairnessWeight, roster);
  const moves = moveCandidates(schedule, date, openCode, shiftType, exclude, profs, stats, coverAvg, fairnessWeight, roster);
  const casc = cascades(schedule, name, date, openCode.toUpperCase(), shiftType, moves, profs, stats, coverAvg, fairnessWeight, roster);
  const unavailable = unavailableQualified(schedule, date, openCode, shiftType, exclude, profs, roster);
  const deep = deepCascades(schedule, name, date, openCode.toUpperCase(), shiftType, profs, stats, coverAvg, fairnessWeight, roster);
  return {
    open_shift: {
      name, date, shift_type: shiftType,
      code: openShift ? openShift.code : null, meaning: openMeaning,
      start: openShift ? openShift.start : null, end: openShift ? openShift.end : null,
    },
    free_candidates: free.slice(0, 8),
    move_candidates: moves.slice(0, 8),
    cascades: casc.slice(0, 5),
    deep_cascades: deep.slice(0, 3),
    unavailable_qualified: unavailable.slice(0, 8),
  };
}

function moveShift(byName: Record<string, J>, frm: string, date: string, shiftType: string, to: string): void {
  const src = byName[frm], dst = byName[to];
  if (!src || !dst) return;
  for (const s of [...src.shifts]) {
    if (s.date === date && s.shift_type === shiftType && s.category === "location") {
      src.shifts.splice(src.shifts.indexOf(s), 1);
      dst.shifts.push({ ...s, swapped_from: frm });
      dst.shifts.sort((x: J, y: J) => cmpStr(x.date, y.date) || cmpStr(x.shift_type, y.shift_type));
      return;
    }
  }
}

export function applySwaps(schedule: J, swaps: J[]): J {
  const byName: Record<string, J> = {};
  for (const p of schedule.people ?? []) if (p.name) byName[p.name] = p;
  for (const sw of swaps ?? []) {
    if (sw.status !== "approved") continue;
    moveShift(byName, sw.a_person, sw.a_date, sw.a_type, sw.b_person);
    moveShift(byName, sw.b_person, sw.b_date, sw.b_type, sw.a_person);
  }
  return schedule;
}

export function applyOverrides(schedule: J, callouts: J[]): J {
  const sched = deepCopy(schedule);
  const byName: Record<string, J> = {};
  for (const p of sched.people ?? []) if (p.name) byName[p.name] = p;

  for (const co of callouts) {
    const person = byName[co.name];
    if (!person) continue;
    for (const s of person.shifts) {
      if (s.date === co.date && s.shift_type === co.shift_type) {
        s.available = false;
        s.called_out = co.reason ?? "called out";
        const unav: J[] = person.unavailable ?? (person.unavailable = []);
        if (!unav.some((u) => u.date === co.date)) unav.push({ date: co.date, reason: co.reason ?? "called out" });
        break;
      }
    }
    const cover = co.covered_by;
    if (cover && byName[cover]) {
      const code: string = co.code || findOpenShift(schedule, co.name, co.date, co.shift_type)?.code || "";
      const [start, end, crosses] = shiftWindow(code, co.shift_type);
      const info = code ? decode(code) : { category: null, meaning: null };
      byName[cover].shifts.push({
        date: co.date, code, shift_type: co.shift_type, category: info.category, meaning: info.meaning,
        start, end, crosses_midnight: crosses, available: true, covering_for: co.name,
      });
      byName[cover].shifts.sort((a: J, b: J) => cmpStr(a.date, b.date) || cmpStr(a.shift_type, b.shift_type));
    }
  }
  return sched;
}
