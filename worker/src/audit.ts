/** Port of server/audit.py — append-only activity log (rows instead of a jsonl file). */
import type { Files } from "./files";
import { J, isoNow } from "./util";

const LOG = "audit.jsonl";
const PERSON_KEYS = ["name", "person", "covered_by", "mover", "backfill", "claimer", "a_person", "b_person", "with"];

export class AuditLog {
  constructor(private files: Files) {}

  log(actor: string, action: string, details: J = null): void {
    this.files.appendLine(LOG, JSON.stringify({ ts: isoNow(), actor, action, details: details ?? {} }));
  }

  /** Most recent entries first. */
  tail(n = 200): J[] {
    const out: J[] = [];
    for (const line of this.files.tailLines(LOG, n)) {
      try { out.push(JSON.parse(line)); } catch { /* skip bad line */ }
    }
    return out.reverse();
  }

  forPerson(person: string, scan = 1000): J[] {
    if (!person) return [];
    const target = person.trim().toLowerCase();
    const out: J[] = [];
    for (const entry of this.tail(scan)) {
      const details = entry.details ?? {};
      const values = new Set(PERSON_KEYS.map((k) => String(details[k] ?? "").trim().toLowerCase()));
      if (values.has(target)) out.push(entry);
    }
    return out;
  }
}
