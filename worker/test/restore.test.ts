/** Migration path: a backup zip made by the Pi's Python app restores into the Worker app. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { App } from "../src/app";
import { MemoryFiles } from "../src/files";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
const fx = (f: string) => join(import.meta.dirname, "fixtures", f);
const env = { APP_USERNAME: "admin", APP_PASSWORD: "golden-pass", SECRET_KEY: "k", TIMEZONE: "America/Los_Angeles" };
const expected: Record<string, J> = JSON.parse(readFileSync(fx("pi_backup.json"), "utf8"));

async function call(app: App, method: string, path: string, opts: { cookie?: string; json?: J; zip?: Uint8Array } = {}) {
  const headers: Record<string, string> = {};
  if (opts.cookie) headers.cookie = opts.cookie;
  let body: BodyInit | undefined;
  if (opts.json !== undefined) { body = JSON.stringify(opts.json); headers["content-type"] = "application/json"; }
  if (opts.zip) { const fd = new FormData(); fd.append("file", new Blob([opts.zip]), "backup.zip"); body = fd; }
  return app.handle(new Request("http://testserver" + path, { method, headers, body }));
}
async function login(app: App, username: string, password: string): Promise<string | null> {
  const r = await call(app, "POST", "/api/login", { json: { username, password } });
  return r.status === 200 ? r.headers.get("set-cookie")!.split(";")[0] : null;
}

describe("restore a backup made by the Python app", () => {
  const app = new App(new MemoryFiles(), env);
  let cookie: string;

  it("restores", async () => {
    cookie = (await login(app, "admin", "golden-pass"))!;
    expect(cookie).toBeTruthy();
    const r = await call(app, "POST", "/api/restore", { cookie, zip: new Uint8Array(readFileSync(fx("pi_backup.zip"))) });
    expect(r.status).toBe(200);
    const body = (await r.json()) as J;
    expect(body.restored).toBeGreaterThan(5);
  });

  it("state matches what the Python app served", async () => {
    cookie = (await login(app, "admin", "golden-pass"))!;
    for (const [path, want] of Object.entries(expected)) {
      const r = await call(app, "GET", path, { cookie });
      expect(r.status, path).toBe(200);
      expect(await r.json(), path).toEqual(want);
    }
  });

  it("accounts hashed by Python (200k PBKDF2) still sign in; bootstrap admin works", async () => {
    expect(await login(app, "alice", "alice-pass")).toBeTruthy();
    expect(await login(app, "carol", "carol-pass")).toBeTruthy();
    expect(await login(app, "alice", "wrong")).toBeNull();
  });

  it("existing calendar tokens keep serving their feeds", async () => {
    const people = expected["/api/people"] as J[];
    expect(people.length).toBeGreaterThan(0);
    for (const p of people) {
      const token = p.ics_url.split("/").pop();
      const r = await call(app, "GET", `/calendar/${token}`);
      expect(r.status).toBe(200);
      expect(await r.text()).toContain("BEGIN:VCALENDAR");
    }
  });

  it("audit history carried over", async () => {
    const r = await call(app, "GET", "/api/audit?limit=1000", { cookie });
    expect(((await r.json()) as J[]).length).toBeGreaterThan(50);
  });

  it("round-trips its own backup", async () => {
    const dl = await call(app, "GET", "/api/backup", { cookie });
    expect(dl.status).toBe(200);
    const zip = new Uint8Array(await dl.arrayBuffer());
    const names = Object.keys(unzipSync(zip));
    expect(names).toEqual(expect.arrayContaining(["users.json", "schedule.json", "tokens.json", "audit.jsonl"]));
    expect(names).not.toContain("secret_key");

    const fresh = new App(new MemoryFiles(), env);
    const c2 = (await login(fresh, "admin", "golden-pass"))!;
    const r = await call(fresh, "POST", "/api/restore", { cookie: c2, zip });
    expect(r.status).toBe(200);
    for (const path of ["/api/schedule", "/api/people", "/api/archive"]) {
      expect(await (await call(fresh, "GET", path, { cookie: c2 })).json(), path).toEqual(expected[path]);
    }
  });

  it("rejects bad uploads and path traversal", async () => {
    const bad = await call(app, "POST", "/api/restore", { cookie, zip: new Uint8Array([1, 2, 3]) });
    expect(bad.status).toBe(400);
    const { zipSync } = await import("fflate");
    const evil = zipSync({ "../../etc/passwd": new Uint8Array([65]) });
    expect((await call(app, "POST", "/api/restore", { cookie, zip: evil })).status).toBe(400);
  });
});
