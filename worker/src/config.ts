/** Port of server/config.py — configuration comes from Worker secrets/vars. */
import { randomBytes } from "node:crypto";
import type { Files } from "./files";

export interface Env {
  APP_USERNAME?: string;
  APP_PASSWORD?: string;
  SECRET_KEY?: string;
  TIMEZONE?: string;
  PUBLIC_BASE_URL?: string;
  SESSION_HTTPS_ONLY?: string;
  LOGIN_MAX_ATTEMPTS?: string;
  LOGIN_LOCKOUT_SECONDS?: string;
  SCHEDULER: DurableObjectNamespace;
  ASSETS: Fetcher;
}

export interface Config {
  APP_USERNAME: string;
  APP_PASSWORD: string;
  TIMEZONE: string;
  PUBLIC_BASE_URL: string;
  LOGIN_MAX_ATTEMPTS: number;
  LOGIN_LOCKOUT_SECONDS: number;
  SESSION_HTTPS_ONLY: boolean;
  SECRET_KEY: string;
  USING_DEFAULT_PASSWORD: boolean;
  APP_VERSION: string;
}

export const APP_VERSION = "1.1";
const intOr = (v: string | undefined, d: number) => { const n = parseInt(v ?? "", 10); return Number.isFinite(n) ? n : d; };

export function loadConfig(env: Partial<Env>, files: Files): Config {
  const APP_PASSWORD = env.APP_PASSWORD || "changeme";
  let key = env.SECRET_KEY;
  if (!key) {
    key = files.readText("secret_key")?.trim() ?? "";
    if (!key) { key = randomBytes(32).toString("hex"); files.writeText("secret_key", key); }
  }
  return {
    APP_USERNAME: env.APP_USERNAME || "admin",
    APP_PASSWORD,
    TIMEZONE: env.TIMEZONE || "America/Los_Angeles",
    PUBLIC_BASE_URL: (env.PUBLIC_BASE_URL ?? "").replace(/\/+$/, ""),
    LOGIN_MAX_ATTEMPTS: intOr(env.LOGIN_MAX_ATTEMPTS, 5),
    LOGIN_LOCKOUT_SECONDS: intOr(env.LOGIN_LOCKOUT_SECONDS, 900),
    SESSION_HTTPS_ONLY: ["1", "true", "yes", "on"].includes((env.SESSION_HTTPS_ONLY ?? "false").toLowerCase()),
    SECRET_KEY: key,
    USING_DEFAULT_PASSWORD: APP_PASSWORD === "changeme",
    APP_VERSION,
  };
}
