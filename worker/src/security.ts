/** Port of server/security.py — login throttle (F1) and TOTP (F2). */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export class LoginThrottle {
  private state = new Map<string, { fails: number; until: number | null }>();
  constructor(public maxAttempts = 5, public lockoutSeconds = 900, private now: () => number = () => Date.now() / 1000) {}

  retryAfter(key: string): number {
    const rec = this.state.get(key);
    if (!rec || !rec.until) return 0;
    const remaining = rec.until - this.now();
    if (remaining <= 0) { this.state.delete(key); return 0; }
    return Math.ceil(remaining); // == Python int(remaining)+1 without a frozen-clock off-by-one
  }
  recordFailure(key: string): number {
    let rec = this.state.get(key);
    if (!rec) { rec = { fails: 0, until: null }; this.state.set(key, rec); }
    rec.fails += 1;
    if (rec.fails >= this.maxAttempts) { rec.until = this.now() + this.lockoutSeconds; return this.lockoutSeconds; }
    return 0;
  }
  reset(key: string): void { this.state.delete(key); }
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function b32encode(buf: Uint8Array): string {
  let bits = 0, value = 0, out = "";
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out; // unpadded
}

export function b32decode(s: string): Uint8Array {
  const clean = s.toUpperCase().replace(/=+$/, "");
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("Non-base32 digit found");
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Uint8Array.from(out);
}

export const generateTotpSecret = (): string => b32encode(randomBytes(20));

export function hotp(secretB32: string, counter: number, digits = 6): string {
  const key = b32decode(secretB32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", key).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(code % 10 ** digits).padStart(digits, "0");
}

const safeEq = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function verifyTotp(secretB32: string, code: string, windowSteps = 1, step = 30, nowSec = Date.now() / 1000): boolean {
  if (!secretB32 || !code) return false;
  code = String(code).trim().replace(/ /g, "");
  if (!/^\d+$/.test(code)) return false;
  const counter = Math.floor(nowSec / step);
  let ok = false;
  for (let drift = -windowSteps; drift <= windowSteps; drift++) {
    if (safeEq(hotp(secretB32, counter + drift), code)) ok = true;
  }
  return ok;
}

export function totpUri(secretB32: string, account: string, issuer = "fastmodel"): string {
  const q = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `otpauth://totp/${q(`${issuer}:${account}`)}?secret=${secretB32}&issuer=${q(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
