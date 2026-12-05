/** Port of server/exports.py — CSV exports (python csv "excel" dialect). */
import { J } from "./util";

function field(v: J): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const line = (vals: J[]) => vals.map(field).join(",") + "\r\n";

function rows(person: J): J[][] {
  return (person.shifts ?? []).map((s: J) => [
    s.date, s.shift_type, s.code, s.meaning || "", s.start || "", s.end || "",
    (s.available ?? true) ? "" : "called out", s.covering_for || "",
  ]);
}

export function scheduleCsv(schedule: J): string {
  let out = line(["person", "date", "shift_type", "code", "meaning", "start", "end", "available", "covering_for"]);
  for (const p of schedule.people ?? []) {
    if (!p.name) continue;
    for (const r of rows(p)) out += line([p.name, ...r]);
  }
  return out;
}

export function personCsv(schedule: J, name: string): string | null {
  const person = (schedule.people ?? []).find((p: J) => p.name === name);
  if (!person) return null;
  let out = line(["date", "shift_type", "code", "meaning", "start", "end", "available", "covering_for"]);
  for (const r of rows(person)) out += line(r);
  return out;
}
