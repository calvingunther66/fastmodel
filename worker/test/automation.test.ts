/** Worker-specific automation (no filesystem inbox): push-based ingest + MCP. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { App } from "../src/app";
import { MemoryFiles } from "../src/files";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
const fx = (f: string) => new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", f)));
const app = new App(new MemoryFiles(), { APP_USERNAME: "admin", APP_PASSWORD: "pw", SECRET_KEY: "k" });

async function req(method: string, path: string, o: { cookie?: string; bearer?: string; json?: J; raw?: Uint8Array } = {}) {
  const headers: Record<string, string> = {};
  if (o.cookie) headers.cookie = o.cookie;
  if (o.bearer) headers.authorization = "Bearer " + o.bearer;
  let body: BodyInit | undefined;
  if (o.json !== undefined) { body = JSON.stringify(o.json); headers["content-type"] = "application/json"; }
  if (o.raw) { body = o.raw; headers["content-type"] = "application/octet-stream"; }
  return app.handle(new Request("http://t" + path, { method, headers, body }));
}

describe("API-token ingest", async () => {
  const login = await req("POST", "/api/login", { json: { username: "admin", password: "pw" } });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const tok = ((await (await req("POST", "/api/tokens", { cookie, json: { name: "bot" } })).json()) as J).token as string;

  it("rejects without a token / without bytes", async () => {
    expect((await req("POST", "/api/automation/upload", { raw: fx("http_a.xlsx") })).status).toBe(401);
    expect((await req("POST", "/api/automation/upload", { bearer: tok })).status).toBe(400);
  });

  it("added -> unchanged -> updated(sheet pinned)", async () => {
    const a = (await (await req("POST", "/api/automation/upload?filename=a.xlsx", { bearer: tok, raw: fx("http_a.xlsx") })).json()) as J;
    expect(a).toMatchObject({ status: "added", file: "a.xlsx", sheet: "Tab 0", people: 7 });
    const again = (await (await req("POST", "/api/automation/upload", { bearer: tok, raw: fx("http_a.xlsx") })).json()) as J;
    expect(again.status).toBe("unchanged");
    const pinned = (await (await req("POST", "/api/automation/upload?sheet=Tab%200", { bearer: tok, raw: fx("http_a.xlsx") })).json()) as J;
    expect(pinned.status).toBe("updated");
    const b = (await (await req("POST", "/api/automation/upload", { bearer: tok, raw: fx("http_b.xlsx") })).json()) as J;
    expect(b.status).toBe("updated"); // same period, new content
    const c = (await (await req("POST", "/api/automation/upload", { bearer: tok, raw: fx("http_c.xlsx") })).json()) as J;
    expect(c.status).toBe("added"); // new period
    const st = (await (await req("GET", "/api/automation/status", { bearer: tok })).json()) as J;
    expect(st.periods_ingested).toHaveLength(2);
    expect(st.last.by).toBe("token:bot");
  });

  it("MCP: ingest_workbook / inspect_latest / schedule_status", async () => {
    const call = async (name: string, args: J = {}) => {
      const r = (await (await req("POST", "/claude-mcp", { bearer: tok, json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } })).json()) as J;
      return r.result;
    };
    const up = await call("ingest_workbook", { content_base64: Buffer.from(fx("http_a.xlsx")).toString("base64"), filename: "mcp.xlsx" });
    expect(JSON.parse(up.content[0].text).status).toBe("unchanged"); // seen before
    const pinned = await call("ingest_workbook", { content_base64: Buffer.from(fx("http_a.xlsx")).toString("base64"), sheet: "Tab 0" });
    expect(JSON.parse(pinned.content[0].text).status).toBe("updated");
    const insp = JSON.parse((await call("inspect_latest")).content[0].text);
    expect(insp.suggested_sheet).toBe("Tab 0");
    const bad = await call("ingest_workbook", {});
    expect(bad.isError).toBe(true);
    const audit = (await (await req("GET", "/api/audit?limit=5", { cookie })).json()) as J[];
    expect(JSON.stringify(audit)).not.toContain("UEsDB"); // the base64 payload never lands in the log
  });
});
