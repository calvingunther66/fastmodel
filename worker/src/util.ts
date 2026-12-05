/** Small helpers that reproduce Python semantics the server code relies on. */
import { randomBytes } from "node:crypto";
import { addDays, isValidIso, pyWeekday } from "./definitions";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type J = any;

export { addDays, isValidIso, pyWeekday };

/** Python round(x) -> int: round-half-to-even. */
export function pyRound(x: number): number {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff < 0.5) return f;
  if (diff > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

/** Python round(x, n): round-half-to-even on the exact binary value. */
export function pyRoundN(x: number, n: number): number {
  if (n === 0) return pyRound(x);
  const p = 10 ** n;
  const s = x * p;
  if (Math.abs(s - Math.trunc(s)) === 0.5 && s / p === x) return pyRound(s) / p;
  return Number(x.toFixed(n));
}

/** Python f"{x:.{n}f}" */
export function pyFixed(x: number, n: number): string {
  const p = 10 ** n;
  const s = x * p;
  if (Math.abs(s - Math.trunc(s)) === 0.5 && s / p === x) return (pyRound(s) / p).toFixed(n);
  return x.toFixed(n);
}

/** comparison for sorting by Python str / tuple ordering */
export const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const cmpNum = (a: number, b: number): number => a - b;

export const deepCopy = <T>(x: T): T => (x === undefined ? x : (JSON.parse(JSON.stringify(x)) as T));

/** datetime.now(utc).isoformat() */
export function isoNow(now: Date = new Date()): string {
  const s = now.toISOString(); // 2026-12-05T12:00:00.123Z
  return s.replace("Z", "000+00:00");
}

export const tokenHex = (nbytes: number): string => randomBytes(nbytes).toString("hex");
/** secrets.token_urlsafe(n): n random bytes, base64url without padding */
export const tokenUrlsafe = (nbytes: number): string => randomBytes(nbytes).toString("base64url");

/** days between two ISO dates (a - b) */
export function daysBetween(a: string, b: string): number {
  const [ya, ma, da] = a.split("-").map(Number);
  const [yb, mb, db] = b.split("-").map(Number);
  return Math.round((Date.UTC(ya, ma - 1, da) - Date.UTC(yb, mb - 1, db)) / 86400000);
}

/** YYYY-MM-DD for "today" in an IANA time zone */
export function todayIn(tz: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
  return parts; // en-CA => YYYY-MM-DD
}

/** Python's `dict.get(k) or default` for JSON-ish values */
export const truthy = (v: J): boolean =>
  !(v === undefined || v === null || v === false || v === 0 || v === "" ||
    (Array.isArray(v) && v.length === 0) ||
    (typeof v === "object" && !Array.isArray(v) && v !== null && Object.keys(v).length === 0));

/** ValueError analogue */
export class ValueError extends Error {}
export class KeyError extends Error {}
export class HttpError extends Error {
  constructor(public status: number, public detail: J, public headers: Record<string, string> = {}) {
    super(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
}

/** Python int(x) for JSON-ish values (raises ValueError like Python) */
export function pyInt(v: J): number {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new ValueError("cannot convert float to integer");
    return Math.trunc(v);
  }
  if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) return parseInt(v, 10);
  throw new ValueError(`invalid literal for int(): ${JSON.stringify(v)}`);
}

/** Python float(x) for JSON-ish values; TypeError for null/objects */
export function pyFloat(v: J): number {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const t = v.trim();
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return Number(t);
    if (/^[+-]?(inf|infinity|nan)$/i.test(t)) return Number(t.replace(/inf(inity)?/i, "Infinity").replace(/nan/i, "NaN"));
    throw new ValueError(`could not convert string to float: ${JSON.stringify(v)}`);
  }
  throw new TypeError("float() argument must be a string or a real number");
}
