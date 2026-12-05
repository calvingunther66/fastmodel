/** Port of server/mcp.py — minimal MCP (JSON-RPC over HTTP) server for the agent endpoint. */
import type { Automation } from "./automation";
import type { ScheduleStore } from "./store";
import { J } from "./util";

/** json.dumps(..., indent=2) escapes non-ASCII as \uXXXX by default */
const pyJson = (v: J): string => JSON.stringify(v, null, 2).replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

export const PROTOCOL_VERSION = "2024-11-05";

export const TOOLS: J[] = [
  { name: "list_spreadsheets", description: "List the stored workbook (size, upload time and a content hash). A Worker has no inbox folder: push new workbooks with ingest_workbook or POST /api/automation/upload.",
    inputSchema: { type: "object", properties: {} } },
  { name: "inspect_latest", description: "Parse the stored workbook WITHOUT importing it, returning each tab's name, people count, date range and whether it looks like a draft, plus a suggested_sheet. Use this to choose the right tab before ingest_latest.",
    inputSchema: { type: "object", properties: {} } },
  { name: "ingest_latest", description: "Re-ingest the stored workbook, optionally pinning a sheet name (otherwise the best sheet is auto-picked). Idempotent: reports 'unchanged', 'updated' (same period, new content) or 'added' (a new month/period).",
    inputSchema: { type: "object", properties: { sheet: { type: "string", description: "Optional exact sheet/tab name." } } } },
  { name: "ingest_workbook", description: "Upload a new .xlsx workbook (base64) and ingest it. Idempotent like ingest_latest: 'unchanged', 'updated' or 'added'.",
    inputSchema: { type: "object", properties: {
      content_base64: { type: "string", description: "The .xlsx file, base64-encoded." },
      filename: { type: "string", description: "Optional original file name." },
      sheet: { type: "string", description: "Optional exact sheet/tab name." } }, required: ["content_base64"] } },
  { name: "schedule_status", description: "Summary of the currently active schedule and the automation state (periods ingested, last run).",
    inputSchema: { type: "object", properties: {} } },
  { name: "validate_latest", description: "Run the schedule validator on the active schedule and return any problems (unqualified assignments, no-nights violations, double-bookings, understaffed days, fatigue) with a summary. Use after ingest_latest to report issues in the new month.",
    inputSchema: { type: "object", properties: {} } },
  { name: "coverage_plan", description: "Draft a ranked coverage plan for an open shift WITHOUT changing anything (read-only). Returns free/move/cascade candidates with explanations, for an admin to review and approve.",
    inputSchema: { type: "object", properties: {
      name: { type: "string", description: "person who is out" },
      date: { type: "string", description: "ISO date YYYY-MM-DD" },
      shift_type: { type: "string", description: "day | midshift | night" } }, required: ["name", "date", "shift_type"] } },
];

function callTool(name: string, args: J, automation: Automation, store: ScheduleStore, services: J, actor: string): J {
  try {
    let payload: J;
    if (name === "list_spreadsheets") payload = automation.listSpreadsheets();
    else if (name === "inspect_latest") payload = automation.inspectLatest();
    else if (name === "ingest_latest") payload = automation.ingest(null, { sheet: args.sheet, actor: "mcp" });
    else if (name === "ingest_workbook") {
      const b64 = String(args.content_base64 ?? "");
      if (!b64) throw new Error("content_base64 is required");
      const bytes = Uint8Array.from(Buffer.from(b64, "base64"));
      payload = automation.ingest(bytes, { sheet: args.sheet, actor: actor || "mcp", filename: args.filename });
    } else if (name === "schedule_status") {
      const sched = store.getSchedule() ?? {};
      payload = {
        active_sheet: sched.parsed_sheet ?? null, date_range: sched.date_range ?? null,
        people: (sched.people ?? []).filter((p: J) => p.name).length, automation: automation.status(),
      };
    } else if (name === "validate_latest") {
      const fn = services?.validate;
      payload = fn ? fn() : { error: "validation unavailable" };
    } else if (name === "coverage_plan") {
      const fn = services?.coverage_plan;
      payload = fn ? fn(args.name, args.date, args.shift_type) : { error: "coverage planning unavailable" };
    } else {
      return { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true };
    }
    return { content: [{ type: "text", text: pyJson(payload) }] };
  } catch (exc) {
    return { content: [{ type: "text", text: `error: ${(exc as Error).message}` }], isError: true };
  }
}

/** Handle one JSON-RPC message; null for notifications. */
export function handle(req: J, automation: Automation, store: ScheduleStore,
  onTool: ((name: string, args: J) => void) | null, services: J, actor = ""): J | null {
  const method = req.method;
  const rid = req.id ?? null;
  const params = req.params || {};
  let result: J;
  if (method === "initialize") {
    result = { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "fastmodel-scheduler", version: "1.0" } };
  } else if (typeof method === "string" && method.startsWith("notifications/")) {
    return null;
  } else if (method === "ping") {
    result = {};
  } else if (method === "tools/list") {
    result = { tools: TOOLS };
  } else if (method === "tools/call") {
    const name = params.name;
    const args = params.arguments || {};
    if (onTool) onTool(name, name === "ingest_workbook" ? { ...args, content_base64: `<${String(args.content_base64 ?? "").length} chars>` } : args);
    result = callTool(name, args, automation, store, services, actor);
  } else {
    return { jsonrpc: "2.0", id: rid, error: { code: -32601, message: `method not found: ${method}` } };
  }
  return { jsonrpc: "2.0", id: rid, result };
}
