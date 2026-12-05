/**
 * Replays tools/make_golden_http.py's scenario against the TypeScript app and compares
 * every response with what the real FastAPI app returned (status, type, normalised body).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { App } from "../src/app";
import { MemoryFiles } from "../src/files";
import { hotp } from "../src/security";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
const fx = (f: string) => join(import.meta.dirname, "fixtures", f);
const steps: J[] = JSON.parse(readFileSync(fx("http_scenario.json"), "utf8"));

const VARS: Record<string, string> = {};
const jars = new Map<string, string>();

const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
const DATE_RE = /(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (January|February|March|April|May|June|July|August|September|October|November|December) \d+/g;
const VOLATILE = new Set(["days_until", "evaluated_from", "secret", "otpauth_uri", "inbox", "spreadsheets", "data_dir", "total_bytes", "files"]);

function sub(o: J): J {
  if (typeof o === "string") { for (const [k, v] of Object.entries(VARS)) o = o.split("${" + k + "}").join(v); return o; }
  if (Array.isArray(o)) return o.map(sub);
  if (o && typeof o === "object") return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, sub(v)]));
  return o;
}
function norm(o: J, key: string | null = null): J {
  if (key && VOLATILE.has(key) && o !== null) return `<${key}>`;
  if (Array.isArray(o)) return o.map((v) => norm(v));
  if (o && typeof o === "object") return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, norm(v, k)]));
  if (key && VOLATILE.has(key) && o !== null) return `<${key}>`;
  if (typeof o === "string") {
    if (TS_RE.test(o)) return "<ts>";
    for (const [k, v] of Object.entries(VARS).sort((a, b) => b[1].length - a[1].length)) {
      if (v.length >= 6 && k !== "otp_secret") o = o.split(v).join(`<$${k}>`);
    }
    o = o.replace(DATE_RE, "<date>");
    o = o.replace(/DTSTAMP:\S+/g, "DTSTAMP:<ts>");
    o = o.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[0-9.+:Z]*/g, "<ts>");
    o = o.replace(/"inbox": "[^"]*"/g, '"inbox": "<inbox>"');
    return o.replace(/"spreadsheets": \d+/g, '"spreadsheets": 0');
  }
  return o;
}
const dig = (o: J, path: string) => path.split(".").reduce((a, p) => (Array.isArray(a) ? a[Number(p)] : a[p]), o);

const app = new App(new MemoryFiles(), {
  APP_USERNAME: "admin", APP_PASSWORD: "golden-pass", SECRET_KEY: "golden-secret", TIMEZONE: "America/Los_Angeles",
});

async function run(st: J): Promise<Response> {
  const as: string = st.as ?? "";
  const jar = as.startsWith("bearer:") ? "" : "j:" + as;
  const headers: Record<string, string> = { ...(sub(st.headers) ?? {}) };
  if (as.startsWith("bearer:")) headers.authorization = "Bearer " + VARS[as.split(":")[1]];
  else if (jars.get(jar)) headers.cookie = jars.get(jar)!;
  let body: BodyInit | undefined;
  if (st.json !== null && st.json !== undefined) {
    let j = sub(st.json);
    if (st.otp_from) j = { ...j, otp: hotp(VARS[st.otp_from], Math.floor(Date.now() / 1000 / 30)) };
    body = JSON.stringify(j);
    headers["content-type"] = "application/json";
  }
  if (st.files) {
    const fd = new FormData();
    for (const [k, f] of Object.entries<string>(st.files)) fd.append(k, new Blob([readFileSync(fx(f))]), f);
    for (const [k, v] of Object.entries<string>(sub(st.form ?? {}))) fd.append(k, v);
    body = fd;
  }
  const url = "http://testserver" + sub(st.path).split("/").map((p: string, i: number) => (i === 0 ? p : encodeURI(p))).join("/");
  const res = await app.handle(new Request(url, { method: st.method, headers, body }));
  const sc = res.headers.get("set-cookie");
  if (sc && jar) {
    const m = /^session=([^;]*)/.exec(sc);
    if (m) { if (m[1] === "" || /Max-Age=0/.test(sc)) jars.delete(jar); else jars.set(jar, `session=${m[1]}`); }
  }
  return res;
}

describe("HTTP behaviour matches the FastAPI app", () => {
  steps.forEach((st, i) => {
    it(`${String(i).padStart(3, "0")} ${st.as ?? "anon"} ${st.method} ${st.path}${st.note ? " — " + st.note : ""}`, async () => {
      const res = await run(st);
      const ctype = (res.headers.get("content-type") ?? "").split(";")[0];
      const got: J = { status: res.status, ctype };
      if (ctype === "application/json") {
        const data = (await res.json()) as J;
        if (st.capture) for (const [v, p] of Object.entries<string>(st.capture)) VARS[v] = String(dig(data, p));
        if (st.capture_tokens) for (const row of data) VARS["tok:" + row.name] = row.ics_url.split("/").pop()!.replace(/\.ics$/, "");
        got.body = norm(data);
      } else if (["text/csv", "text/calendar", "text/html", "application/atom+xml"].includes(ctype)) {
        got.body = norm(await res.text());
      } else if ((await res.arrayBuffer()).byteLength) got.bytes = true;
      expect(got).toEqual(st.expect);
    });
  });
});
