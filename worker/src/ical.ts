/** Port of server/ical.py — per-person iCalendar feed (matches python-icalendar 7.x output). */
import { addDays } from "./definitions";
import { J } from "./util";

const enc = new TextEncoder();

function escapeText(t: string): string {
  const BS = String.fromCharCode(92);
  return t.split(BS + "N").join("\n").split(BS).join(BS + BS).split(";").join(BS + ";").split(",").join(BS + ",")
    .split("\r\n").join(BS + "n").split("\n").join(BS + "n").split("\r").join(BS + "n");
}

/** RFC 5545 line folding exactly as icalendar's _foldline (limit 75 octets). */
export function foldLine(line: string, limit = 75): string {
  const folded: string[] = [];
  let cur: string[] = [];
  let bytes = 0;
  for (const ch of line) {
    const len = enc.encode(ch).length;
    if (cur.length && bytes + len >= limit) {
      if (cur.length > 1 && (cur[cur.length - 1] === "\\" || cur[cur.length - 1] === "^")) {
        const esc = cur.pop()!;
        folded.push(cur.join(""));
        cur = [esc];
        bytes = enc.encode(esc).length;
      } else {
        folded.push(cur.join(""));
        cur = [];
        bytes = 0;
      }
    }
    cur.push(ch);
    bytes += len;
  }
  if (cur.length) folded.push(cur.join(""));
  return folded.join("\r\n ");
}

function wallAt(utcMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(new Date(utcMs));
  const g = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second"));
}

/** wall-clock time in `tz` -> UTC ms, with Python zoneinfo's fold=0 semantics */
export function localToUtcMs(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const o1 = wallAt(wall - 86400000, tz) - (wall - 86400000);
  const o2 = wallAt(wall + 86400000, tz) - (wall + 86400000);
  const c1 = wall - o1, c2 = wall - o2;
  const v1 = wallAt(c1, tz) === wall, v2 = wallAt(c2, tz) === wall;
  if (v1 && v2) return Math.min(c1, c2);
  if (v1) return c1;
  if (v2) return c2;
  return c1;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
function fmtUtc(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}
const fmtDate = (iso: string) => iso.replace(/-/g, "");

function durationIcal(minutes: number): string {
  // timedelta(minutes=-N) as icalendar's vDuration renders it
  let sign = "";
  let totalSec = Math.round(minutes * 60);
  if (totalSec < 0) { sign = "-"; totalSec = -totalSec; }
  const days = Math.floor(totalSec / 86400);
  const rem = totalSec % 86400;
  let timepart = "";
  if (rem) {
    timepart = "T";
    const hours = Math.floor(rem / 3600), mins = Math.floor((rem % 3600) / 60), secs = rem % 60;
    if (hours) timepart += `${hours}H`;
    if (mins || (hours && secs)) timepart += `${mins}M`;
    if (secs) timepart += `${secs}S`;
  }
  if (days === 0 && timepart) return `${sign}P${timepart}`;
  return `${sign}P${days}D${timepart}`;
}

type Prop = [name: string, value: string, params?: string];

function sortProps(props: Prop[], canonical: string[]): Prop[] {
  const idx = (n: string) => { const i = canonical.indexOf(n); return i < 0 ? canonical.length : i; };
  return props.map((p, i) => ({ p, i })).sort((a, b) => {
    const ia = idx(a.p[0]), ib = idx(b.p[0]);
    if (ia !== ib) return ia - ib;
    if (ia < canonical.length) return a.i - b.i;
    return a.p[0] < b.p[0] ? -1 : a.p[0] > b.p[0] ? 1 : a.i - b.i;
  }).map((x) => x.p);
}

const line = (p: Prop) => foldLine(`${p[0]}${p[2] ? ";" + p[2] : ""}:${p[1]}`);

export function buildIcs(personName: string, shifts: J[], tz: string, reminderMinutes = 0, now: Date = new Date()): string {
  const out: string[] = [];
  const calProps: Prop[] = [
    ["PRODID", "-//fastmodel//schedule//EN"], ["VERSION", "2.0"], ["CALSCALE", "GREGORIAN"], ["METHOD", "PUBLISH"],
    ["X-WR-CALNAME", `${personName} — Work Schedule`], ["X-WR-TIMEZONE", tz],
  ];
  out.push("BEGIN:VCALENDAR");
  for (const p of sortProps(calProps, ["VERSION", "PRODID", "CALSCALE", "METHOD"])) out.push(line(p));
  const dtstamp = fmtUtc(now.getTime());

  for (const s of shifts) {
    const [y, mo, d] = s.date.split("-").map(Number);
    const code: string = s.code ?? "";
    const meaning = s.meaning;
    const shiftType: string = s.shift_type ?? "";
    const label = !meaning ? code : `${code} — ${meaning}`;
    const props: Prop[] = [];
    props.push(["UID", escapeText(`${personName}-${s.date}-${code}-${shiftType}@fastmodel`)]);
    props.push(["DTSTAMP", dtstamp]);
    let summary: string;
    const alarms: Prop[][] = [];
    if (s.start && s.end) {
      const [sh, sm] = s.start.split(":").map(Number);
      const [eh, em] = s.end.split(":").map(Number);
      let endDate = s.date;
      if (s.crosses_midnight) endDate = addDays(s.date, 1);
      const [ey, emo, ed] = endDate.split("-").map(Number);
      props.push(["DTSTART", fmtUtc(localToUtcMs(y, mo, d, sh, sm, tz))]);
      props.push(["DTEND", fmtUtc(localToUtcMs(ey, emo, ed, eh, em, tz))]);
      summary = `${label} (${shiftType})`;
      if (meaning && s.category === "location") props.push(["LOCATION", escapeText(meaning)]);
      props.push(["CATEGORIES", escapeText(shiftType || "shift")]);
      if (reminderMinutes && reminderMinutes > 0) {
        alarms.push(sortProps([
          ["ACTION", "DISPLAY"], ["DESCRIPTION", escapeText(`${label} (${shiftType})`)],
          ["TRIGGER", durationIcal(-reminderMinutes)],
        ], []));
      }
    } else {
      props.push(["DTSTART", fmtDate(s.date), "VALUE=DATE"]);
      props.push(["DTEND", fmtDate(addDays(s.date, 1)), "VALUE=DATE"]);
      summary = label;
    }
    if (s.covering_for) summary = `${label} (${shiftType}) — covering for ${s.covering_for}`;
    props.push(["SUMMARY", escapeText(summary)]);

    const desc: string[] = [];
    if (s.covering_for) desc.push(`Covering for ${s.covering_for}`);
    if (s.available === false) desc.push("⚠ Marked unavailable / called out — needs coverage");
    if (s.approved === true) desc.push("Vacation approved");
    else if (s.approved === false) desc.push("Vacation not yet approved");
    if (s.split_day) desc.push("Split day");
    if (desc.length) props.push(["DESCRIPTION", escapeText(desc.join("; "))]);

    out.push("BEGIN:VEVENT");
    for (const p of sortProps(props, ["SUMMARY", "DTSTART", "DTEND", "DURATION", "DTSTAMP", "UID", "RECURRENCE-ID", "SEQUENCE", "RRULE", "RDATE", "EXDATE"])) out.push(line(p));
    for (const a of alarms) {
      out.push("BEGIN:VALARM");
      for (const p of a) out.push(line(p));
      out.push("END:VALARM");
    }
    out.push("END:VEVENT");
  }
  out.push("END:VCALENDAR");
  return out.join("\r\n") + "\r\n";
}
