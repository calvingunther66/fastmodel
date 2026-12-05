/** Port of server/accounts.py — users, roles, capabilities, password hashing, TOTP, reset codes. */
import { createHash, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import type { Config } from "./config";
import type { Files } from "./files";
import { generateTotpSecret, totpUri, verifyTotp } from "./security";
import { J, KeyError, ValueError, isoNow, tokenHex } from "./util";

export const RESET_CODE_TTL_SECONDS = 24 * 3600;

export const CAPABILITIES = [
  "upload", "generate_schedule", "manage_roster", "manage_coverage", "manage_swaps",
  "manage_users", "view_leaderboard", "tune_scoring", "export", "automate",
];
export const CAPABILITY_PRESETS: Record<string, string[]> = {
  Coordinator: ["manage_coverage", "manage_swaps"],
  Scheduler: ["upload", "generate_schedule", "manage_roster"],
  Analyst: ["view_leaderboard", "tune_scoring", "export"],
  Automation: ["automate"],
};
export const ROLES = ["admin", "member"];

/** New hashes use 100k iterations (the Workers WebCrypto ceiling); the Pi used 200k and
 * those hashes still verify here because node:crypto has no such cap. */
export const PBKDF2_ITERATIONS = 100_000;

export function hashPassword(password: string, iterations = PBKDF2_ITERATIONS): string {
  const salt = tokenHex(16);
  const dk = pbkdf2Sync(Buffer.from(password, "utf8"), Buffer.from(salt, "hex"), iterations, 32, "sha256");
  return `pbkdf2_sha256$${iterations}$${salt}$${dk.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  try {
    const parts = stored.split("$");
    if (parts.length !== 4) return false;
    const [, iters, salt, hexhash] = parts;
    const dk = pbkdf2Sync(Buffer.from(password, "utf8"), Buffer.from(salt, "hex"), parseInt(iters, 10), 32, "sha256").toString("hex");
    const a = Buffer.from(dk), b = Buffer.from(hexhash);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export const hasCap = (user: J, cap: string): boolean =>
  user.role === "admin" || (user.capabilities ?? []).includes(cap);

export function publicView(user: J): J {
  const caps = user.role === "admin" ? CAPABILITIES : (user.capabilities ?? []);
  return {
    username: user.username,
    role: user.role ?? "member",
    person: user.person ?? null,
    capabilities: caps,
    protected: user.protected ?? false,
    totp_enabled: Boolean(user.totp_enabled),
    reset_pending: Boolean(user.reset_code_hash),
  };
}

const nowSec = () => Date.now() / 1000;

export class AccountStore {
  private path = "users.json";
  constructor(private files: Files, private cfg: Config) {
    this.bootstrap();
  }

  private read(): J {
    const t = this.files.readText(this.path);
    return t ? JSON.parse(t) : { users: [] };
  }
  private write(data: J): void { this.files.writeText(this.path, JSON.stringify(data)); }

  /** Ensure the env-configured admin always exists and matches the env password. */
  bootstrap(): void {
    const data = this.read();
    const users: J[] = (data.users ??= []);
    const env = users.find((u) => u.username === this.cfg.APP_USERNAME);
    if (!env) {
      users.push({
        username: this.cfg.APP_USERNAME, password_hash: hashPassword(this.cfg.APP_PASSWORD),
        role: "admin", person: null, capabilities: [], protected: true, created_at: isoNow(),
      });
    } else {
      env.password_hash = hashPassword(this.cfg.APP_PASSWORD);
      env.role = "admin";
      env.protected = true;
    }
    this.write(data);
  }

  list(): J[] { return this.read().users; }
  get(username: string): J | null { return this.list().find((u) => u.username === username) ?? null; }
  authenticate(username: string, password: string): J | null {
    const u = this.get(username);
    return u && verifyPassword(password, u.password_hash) ? u : null;
  }

  create(username: string, password: string, role = "member", person: string | null = null, capabilities: string[] = []): J {
    username = (username ?? "").trim();
    if (!username || !password) throw new ValueError("username and password are required");
    if (!ROLES.includes(role)) throw new ValueError("invalid role");
    const caps = (capabilities ?? []).filter((c) => CAPABILITIES.includes(c));
    const data = this.read();
    if (data.users.some((u: J) => u.username === username)) throw new ValueError("username already exists");
    const user = {
      username, password_hash: hashPassword(password), role, person, capabilities: caps,
      protected: false, created_at: isoNow(),
    };
    data.users.push(user);
    this.write(data);
    return user;
  }

  update(username: string, o: { role?: string | null; person?: string | null; hasPerson?: boolean;
    capabilities?: string[] | null; password?: string | null }): J {
    const data = this.read();
    const user = data.users.find((u: J) => u.username === username);
    if (!user) throw new KeyError(username);
    if (o.role !== undefined && o.role !== null) {
      if (!ROLES.includes(o.role)) throw new ValueError("invalid role");
      if (user.protected && o.role !== "admin") throw new ValueError("the bootstrap admin must stay an admin");
      user.role = o.role;
    }
    if (o.hasPerson) user.person = o.person ?? null;
    if (o.capabilities !== undefined && o.capabilities !== null) {
      user.capabilities = o.capabilities.filter((c) => CAPABILITIES.includes(c));
    }
    if (o.password) user.password_hash = hashPassword(o.password);
    this.write(data);
    return user;
  }

  delete(username: string): void {
    const data = this.read();
    const user = data.users.find((u: J) => u.username === username);
    if (!user) throw new KeyError(username);
    if (user.protected) throw new ValueError("the bootstrap admin cannot be deleted");
    data.users = data.users.filter((u: J) => u.username !== username);
    this.write(data);
  }

  private mutate<T>(username: string, fn: (u: J) => T): T {
    const data = this.read();
    const user = data.users.find((u: J) => u.username === username);
    if (!user) throw new KeyError(username);
    const result = fn(user);
    this.write(data);
    return result;
  }

  issueResetCode(username: string): string {
    const code = randomBytes(4).toString("hex").toUpperCase();
    this.mutate(username, (u) => {
      u.reset_code_hash = hashPassword(code);
      u.reset_expires = nowSec() + RESET_CODE_TTL_SECONDS;
    });
    return code;
  }

  redeemReset(username: string, code: string, newPassword: string): J {
    if (!newPassword) throw new ValueError("a new password is required");
    return this.mutate(username, (u) => {
      const stored = u.reset_code_hash;
      const expires = u.reset_expires || 0;
      if (!stored || nowSec() > expires || !verifyPassword(code || "", stored)) {
        throw new ValueError("invalid or expired reset code");
      }
      u.password_hash = hashPassword(newPassword);
      delete u.reset_code_hash;
      delete u.reset_expires;
      return u;
    });
  }

  beginTotp(username: string): J {
    const secret = generateTotpSecret();
    if (!this.get(username)) throw new KeyError(username);
    this.mutate(username, (u) => { u.totp_pending_secret = secret; u.totp_enabled = Boolean(u.totp_enabled); });
    return { secret, otpauth_uri: totpUri(secret, username) };
  }

  enableTotp(username: string, code: string): void {
    this.mutate(username, (u) => {
      const secret = u.totp_pending_secret;
      if (!secret) throw new ValueError("start 2FA enrollment first");
      if (!verifyTotp(secret, code)) throw new ValueError("that code didn't match — check your authenticator app");
      u.totp_secret = secret;
      u.totp_enabled = true;
      delete u.totp_pending_secret;
    });
  }

  disableTotp(username: string): void {
    this.mutate(username, (u) => { delete u.totp_secret; delete u.totp_pending_secret; u.totp_enabled = false; });
  }

  verifyTotpCode(user: J, code: string): boolean { return verifyTotp(user.totp_secret || "", code || ""); }
}

export { createHash };
