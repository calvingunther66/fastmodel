// Port of schedule_extractor/definitions.py — codes, shift windows, colour helpers.
import type { Cell } from "./xlsx";

export const LOCATIONS: Record<string, string> = {
  BC: "Birth Center",
  HC: "Hillcrest",
  CNV: "Convoy",
  CV: "Convoy",
  VLJ: "Villa La Jolla",
  MC: "Mid City",
  MOS: "Medical Office South",
  T: "Triage",
  APP: "LJ OBGYN APP C (Triage/PP)",
  RB: "RB / Vía Tizón",
  ENC: "Encinitas",
  NTAS: "NTAS",
};

export const STATUS: Record<string, string> = {
  V: "Vacation",
  R: "Request (requested day)",
  BDay: "Birthday request (off)",
  no: "Unavailable / out sick",
  H: "Holiday",
  A: "Available / on-call pool",
  OK: "Available / on-call pool",
  E: "Education",
  NRP: "NRP course (Neonatal Resuscitation Program)",
  JD: "Jury duty",
};

export const CODE_ALIASES: Record<string, string> = { CV: "CNV" };
export const CLINIC_CODES = ["CNV", "VLJ", "RB", "MC", "MOS", "ENC"];
export const CLINICS = new Set([...CLINIC_CODES, "CV"]);

export type Window = [string | null, string | null, boolean];
export const NIGHT_WINDOW: Window = ["19:30", "08:00", true];
export const TRIAGE_WINDOW: Window = ["07:30", "18:00", false];
export const TRIAGE_SHORT_WINDOW: Window = ["07:30", "16:00", false];
export const TRIAGE_STANDARD_HOURS = 10.0;
export const MAX_WEEKLY_HOURS = 40.0;
export const BC_DAY_WINDOW: Window = ["07:30", "20:00", false];
export const HC_DAY_WINDOW: Window = ["07:00", "19:30", false];
export const CLINIC_DAY_WINDOW: Window = ["08:00", "17:00", false];
export const CLINIC_MORNING_WINDOW: Window = ["08:00", "12:00", false];
export const CLINIC_AFTERNOON_WINDOW: Window = ["13:00", "17:00", false];
export const APP_DAY_WINDOW: Window = ["06:30", "19:00", false];
export const RB_ENC_DAY_WINDOW: Window = ["07:00", "16:00", false];
const EARLY_CLINICS = new Set(["RB", "ENC"]);

export const OFFSET_LEVEL: Record<number, string> = { 0: "day", 1: "midshift", 2: "night" };

const STATUS_UPPER = new Map(Object.entries(STATUS).map(([k, v]) => [k.toUpperCase(), v]));
const LOCATIONS_UPPER = new Map(Object.entries(LOCATIONS).map(([k, v]) => [k.toUpperCase(), v]));

/** python str.strip() for the whitespace that matters here */
export const pyStrip = (s: string) => s.replace(/^[\s ]+|[\s ]+$/g, "");

export function decode(code: string): { category: string; meaning: string | null } {
  const upper = pyStrip(code).toUpperCase();
  const st = STATUS_UPPER.get(upper);
  if (st !== undefined) return { category: "status", meaning: st };
  const loc = LOCATIONS_UPPER.get(upper);
  if (loc !== undefined) return { category: "location", meaning: loc };
  return { category: "unknown", meaning: null };
}

export const isKnown = (code: string) => decode(code).category !== "unknown";

export function canonicalCode(code: string | null | undefined): string {
  const upper = pyStrip(code ?? "").toUpperCase();
  return CODE_ALIASES[upper] ?? upper;
}

export function shiftWindow(code: string, shiftType: string, split = false): Window {
  if (decode(code).category === "status") return [null, null, false];
  const upper = pyStrip(code).toUpperCase();
  if (shiftType === "night") return NIGHT_WINDOW;
  if (upper === "T") return TRIAGE_WINDOW;
  if (upper === "APP") return APP_DAY_WINDOW;
  if (upper === "BC") return BC_DAY_WINDOW;
  if (upper === "HC") return HC_DAY_WINDOW;
  if (CLINICS.has(upper)) {
    if (EARLY_CLINICS.has(upper)) {
      if (shiftType === "midshift") return CLINIC_AFTERNOON_WINDOW;
      return split ? CLINIC_MORNING_WINDOW : RB_ENC_DAY_WINDOW;
    }
    if (shiftType === "midshift") return CLINIC_AFTERNOON_WINDOW;
    return split ? CLINIC_MORNING_WINDOW : CLINIC_DAY_WINDOW;
  }
  return [null, null, false];
}

export function triageWindow(otherWeekHours: number): Window {
  return otherWeekHours + TRIAGE_STANDARD_HOURS > MAX_WEEKLY_HOURS ? TRIAGE_SHORT_WINDOW : TRIAGE_WINDOW;
}

/** ISO date helpers (UTC arithmetic, no timezone surprises) */
export function parseIso(date: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
export function isoOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}
export function addDays(date: string, n: number): string {
  const d = parseIso(date);
  d.setUTCDate(d.getUTCDate() + n);
  return isoOf(d);
}
/** python date.weekday(): Monday=0 .. Sunday=6 */
export function pyWeekday(date: string): number {
  return (parseIso(date).getUTCDay() + 6) % 7;
}
export function isValidIso(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const d = parseIso(date);
  return !Number.isNaN(d.getTime()) && isoOf(d) === date;
}

function weekStart(date: string): string {
  const sinceSunday = (pyWeekday(date) + 1) % 7;
  return addDays(date, -sinceSunday);
}

function durationHours(start: string | null | undefined, end: string | null | undefined, crosses: boolean | undefined): number {
  if (!start || !end) return 0;
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  let span = eh * 60 + em - (sh * 60 + sm);
  if (crosses || span <= 0) span += 24 * 60;
  return span / 60;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Shift = Record<string, any>;

export function applyTriageWeeklyAdjustment(shifts: Shift[]): void {
  const byWeek = new Map<string, Shift[]>();
  for (const s of shifts) {
    if (s.category === "location" && s.date) {
      const k = weekStart(s.date);
      if (!byWeek.has(k)) byWeek.set(k, []);
      byWeek.get(k)!.push(s);
    }
  }
  for (const weekShifts of byWeek.values()) {
    const isT = (s: Shift) => pyStrip(s.code ?? "").toUpperCase() === "T";
    const nominal = new Map<Shift, number>();
    for (const s of weekShifts) {
      nominal.set(s, isT(s) ? TRIAGE_STANDARD_HOURS : durationHours(s.start, s.end, s.crosses_midnight));
    }
    let total = 0;
    for (const v of nominal.values()) total += v;
    for (const s of weekShifts) {
      if (!isT(s)) continue;
      const [start, end, crosses] = triageWindow(total - nominal.get(s)!);
      s.start = start; s.end = end; s.crosses_midnight = crosses;
    }
  }
}

// ---- fills ---------------------------------------------------------------
export function fillRgb(cell: Cell): string | null {
  const f = cell.fill;
  if (!f || f.patternType !== "solid") return null;
  if (f.kind !== "rgb") return null;
  const rgb = f.rgb;
  if (typeof rgb !== "string" || rgb.length < 6) return null;
  return rgb.slice(-6).toUpperCase();
}

/** Hashable identity of a cell's solid fill, or null. */
export function fillKey(cell: Cell): string | null {
  const f = cell.fill;
  if (!f || f.patternType !== "solid") return null;
  if (f.kind === "rgb") {
    const rgb = fillRgb(cell);
    return rgb ? `rgb:${rgb}` : null;
  }
  if (f.kind === "theme") {
    if (typeof f.theme !== "number") return null;
    const tint = Math.round((f.tint ?? 0) * 10000) / 10000;
    return `theme:${f.theme}:${tint}`;
  }
  if (f.kind === "indexed") return typeof f.indexed === "number" ? `indexed:${f.indexed}` : null;
  return null;
}

export function isGreenFill(cell: Cell): boolean {
  const hex = fillRgb(cell);
  if (!hex) return false;
  const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
  if ([r, g, b].some(Number.isNaN)) return false;
  return g > r && g > b && g >= 0x80;
}
