/**
 * Port of server/automation.py, adapted for a Worker.
 *
 * A Worker has no filesystem inbox to watch, so there is nothing to poll. Instead the
 * newest workbook is *pushed*: the existing web upload, or `POST /api/automation/upload`
 * (API-token, `automate` capability), or the MCP `ingest_workbook` tool. The idempotent
 * added / updated / unchanged logic is unchanged.
 */
import { createHash } from "node:crypto";
import type { Files } from "./files";
import { extractRoster } from "./roster_extractor";
import { ScheduleStore, isDraftSheet } from "./store";
import { loadWorkbook } from "./xlsx";
import { J, isoNow } from "./util";

const STATE = "automation_state.json";
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

export class Automation {
  constructor(private store: ScheduleStore, private files: Files) {}

  private state(): J {
    const t = this.files.readText(STATE);
    return t ? JSON.parse(t) : { seen_hashes: [], periods: [], last: null };
  }
  private save(s: J) { this.files.writeText(STATE, JSON.stringify(s)); }

  /** The stored workbook, shown in place of the Pi's inbox listing. */
  listSpreadsheets(): J[] {
    const bytes = this.store.workbookBytes();
    if (!bytes) return [];
    const sched = this.store.getRawSchedule() ?? {};
    return [{ name: "current.xlsx", size: bytes.length, modified: sched.uploaded_at ?? null, sha256: sha256(bytes).slice(0, 16) }];
  }

  status(): J {
    const s = this.state();
    return {
      inbox: "n/a (Cloudflare Worker: push workbooks via /api/automation/upload or the upload form)",
      spreadsheets: this.listSpreadsheets().length,
      periods_ingested: s.periods ?? [],
      last: s.last ?? null,
    };
  }

  inspectLatest(): J {
    const bytes = this.store.workbookBytes();
    if (!bytes) return { status: "empty", detail: "no workbook has been uploaded yet" };
    const wb = loadWorkbook(bytes);
    const sheets: J[] = [];
    let best: { key: number[]; title: string } | null = null;
    for (const ws of wb.worksheets) {
      let info: J;
      try {
        const r = extractRoster(ws);
        info = { name: ws.title, people: r.people.filter((p: J) => p.name).length, date_range: r.date_range ?? null, draft: isDraftSheet(ws.title) };
      } catch (exc) {
        info = { name: ws.title, people: 0, error: String((exc as Error).message), draft: true };
      }
      sheets.push(info);
      const key = [info.people, info.draft ? 0 : 1];
      if (!best || key[0] > best.key[0] || (key[0] === best.key[0] && key[1] > best.key[1])) best = { key, title: ws.title };
    }
    return { status: "ok", file: "current.xlsx", sheets, suggested_sheet: best ? best.title : null };
  }

  /** Idempotent ingest of `data` (a new push, or the stored workbook when omitted). */
  ingest(data: Uint8Array | null, opts: { sheet?: string | null; actor?: string; filename?: string } = {}): J {
    const actor = opts.actor ?? "automation";
    const stored = data ?? this.store.workbookBytes();
    if (!stored) return { status: "empty", detail: "no workbook has been uploaded yet" };
    const name = opts.filename || "current.xlsx";
    const digest = sha256(stored);
    const state = this.state();
    if ((state.seen_hashes ?? []).includes(digest) && !opts.sheet) {
      return { status: "unchanged", file: name, detail: "this exact file was already ingested" };
    }
    const result = this.store.ingest(stored, opts.sheet ?? null);
    const dr = result.date_range ?? {};
    const period = `${dr.start ?? "None"}..${dr.end ?? "None"}`;
    const isNew = !(state.periods ?? []).includes(period);
    const seen: string[] = (state.seen_hashes ??= []);
    if (!seen.includes(digest)) seen.push(digest);
    state.seen_hashes = seen.slice(-50);
    if (isNew) (state.periods ??= []).push(period);
    state.last = { at: isoNow(), file: name, period, status: isNew ? "added" : "updated", by: actor };
    this.save(state);
    return {
      status: isNew ? "added" : "updated", file: name, sheet: result.parsed_sheet ?? null,
      available_sheets: result.available_sheets ?? [], period,
      people: (result.people ?? []).filter((p: J) => p.name).length,
    };
  }
}
