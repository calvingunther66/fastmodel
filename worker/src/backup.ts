/** Port of server/backup.py — zip backup / restore of the whole state (fflate). */
import { unzipSync, zipSync } from "fflate";
import type { Files } from "./files";
import { ValueError } from "./util";

const AUDIT = "audit.jsonl";
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Files a backup may carry. Anything else in a zip is ignored (reported as skipped). */
const KNOWN = new Set([
  "users.json", "schedule.json", "tokens.json", "overrides.json", "contacts.json", "availability.json",
  "stats.json", "settings.json", "prefs.json", "swaps.json", "templates.json", "vacations.json",
  "holidays.json", "last_diff.json", "api_tokens.json", "roster.json", "current.xlsx", "automation_state.json",
  AUDIT,
]);
const ARCHIVE_RE = /^archive\/\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}\.json$/;

export function makeBackup(files: Files): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const name of files.list("")) {
    if (name === "secret_key") continue; // the signing key never leaves via a download
    entries[name] = files.read(name)!;
  }
  const lines = files.allLines(AUDIT);
  if (lines.length) entries[AUDIT] = enc.encode(lines.join("\n") + "\n");
  return zipSync(entries, { level: 6 });
}

export function backupFilename(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  return `fastmodel-backup-${stamp}.zip`;
}

export function restoreBackup(files: Files, zipBytes: Uint8Array): { restored: number; skipped: string[] } {
  let entries: Record<string, Uint8Array>;
  try { entries = unzipSync(zipBytes); } catch { throw new ValueError("not a valid backup zip"); }
  const names = Object.keys(entries).filter((n) => !n.endsWith("/"));
  for (const n of names) {
    if (n.startsWith("/") || n.includes("\\") || n.split("/").includes("..")) throw new ValueError(`unsafe path in archive: ${n}`);
  }
  let restored = 0;
  const skipped: string[] = [];
  for (const n of names) {
    const data = entries[n];
    if (n === AUDIT) {
      files.clearLines(AUDIT);
      for (const line of dec.decode(data).split("\n")) if (line.trim()) files.appendLine(AUDIT, line);
      restored++;
    } else if (KNOWN.has(n) || ARCHIVE_RE.test(n)) {
      files.write(n, data);
      restored++;
    } else {
      skipped.push(n); // e.g. secret_key, inbox/*
    }
  }
  return { restored, skipped };
}
