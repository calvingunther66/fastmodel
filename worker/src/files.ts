/**
 * A tiny synchronous "file system" that replaces DATA_DIR. The whole app runs
 * inside one SQLite-backed Durable Object, so reads/writes are synchronous and
 * naturally serialised — which lets the Python store logic port almost verbatim.
 */
export interface Files {
  read(name: string): Uint8Array | null;
  write(name: string, data: Uint8Array): void;
  readText(name: string): string | null;
  writeText(name: string, text: string): void;
  exists(name: string): boolean;
  delete(name: string): void;
  /** names (files only) that start with `prefix`, sorted */
  list(prefix?: string): string[];
  /** every file with its size in bytes (includes the line-log files) */
  inventory(): Array<{ name: string; bytes: number }>;
  // append-only line logs (audit.jsonl)
  appendLine(name: string, line: string): void;
  tailLines(name: string, n: number): string[];
  allLines(name: string): string[];
  clearLines(name: string): void;
  /** delete everything (restore into an empty store) */
  wipe(): void;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export abstract class BaseFiles implements Files {
  abstract read(name: string): Uint8Array | null;
  abstract write(name: string, data: Uint8Array): void;
  abstract exists(name: string): boolean;
  abstract delete(name: string): void;
  abstract list(prefix?: string): string[];
  abstract inventory(): Array<{ name: string; bytes: number }>;
  abstract appendLine(name: string, line: string): void;
  abstract tailLines(name: string, n: number): string[];
  abstract allLines(name: string): string[];
  abstract clearLines(name: string): void;
  abstract wipe(): void;
  readText(name: string): string | null {
    const b = this.read(name);
    return b === null ? null : dec.decode(b);
  }
  writeText(name: string, text: string): void {
    this.write(name, enc.encode(text));
  }
}

/** In-memory implementation: used by tests and `wrangler dev` fallbacks. */
export class MemoryFiles extends BaseFiles {
  private m = new Map<string, Uint8Array>();
  private lines = new Map<string, string[]>();
  read(name: string) { const v = this.m.get(name); return v ? v.slice() : null; }
  write(name: string, data: Uint8Array) { this.m.set(name, data.slice()); }
  exists(name: string) { return this.m.has(name); }
  delete(name: string) { this.m.delete(name); }
  list(prefix = "") { return [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort(); }
  inventory() {
    const out = [...this.m].map(([name, v]) => ({ name, bytes: v.length }));
    for (const [name, ls] of this.lines) out.push({ name, bytes: ls.reduce((a, l) => a + enc.encode(l).length + 1, 0) });
    return out;
  }
  appendLine(name: string, line: string) { (this.lines.get(name) ?? this.lines.set(name, []).get(name)!).push(line); }
  tailLines(name: string, n: number) { return (this.lines.get(name) ?? []).slice(-n); }
  allLines(name: string) { return [...(this.lines.get(name) ?? [])]; }
  clearLines(name: string) { this.lines.delete(name); }
  wipe() { this.m.clear(); this.lines.clear(); }
}

const CHUNK = 900_000; // stay well under the 2 MB SQLite row limit

/** Durable Object SQLite implementation. */
export class SqlFiles extends BaseFiles {
  private cache = new Map<string, Uint8Array>();
  constructor(private sql: SqlStorage) {
    super();
    sql.exec("CREATE TABLE IF NOT EXISTS files (name TEXT NOT NULL, chunk INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (name, chunk))");
    sql.exec("CREATE TABLE IF NOT EXISTS lines (seq INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, line TEXT NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS lines_by_name ON lines (name, seq)");
  }
  read(name: string): Uint8Array | null {
    const hit = this.cache.get(name);
    if (hit) return hit.slice();
    const rows = this.sql.exec("SELECT data FROM files WHERE name = ? ORDER BY chunk", name).toArray();
    if (!rows.length) return null;
    const parts = rows.map((r) => new Uint8Array(r.data as ArrayBuffer));
    const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    if (out.length < 4_000_000) this.cache.set(name, out);
    return out.slice();
  }
  write(name: string, data: Uint8Array): void {
    this.sql.exec("DELETE FROM files WHERE name = ?", name);
    if (data.length === 0) {
      this.sql.exec("INSERT INTO files (name, chunk, data) VALUES (?, 0, ?)", name, new ArrayBuffer(0));
    }
    for (let i = 0, c = 0; i < data.length; i += CHUNK, c++) {
      const part = data.slice(i, i + CHUNK);
      this.sql.exec("INSERT INTO files (name, chunk, data) VALUES (?, ?, ?)", name, c, part.buffer as ArrayBuffer);
    }
    this.cache.delete(name);
  }
  exists(name: string) {
    return this.cache.has(name) || this.sql.exec("SELECT 1 FROM files WHERE name = ? LIMIT 1", name).toArray().length > 0;
  }
  delete(name: string) { this.sql.exec("DELETE FROM files WHERE name = ?", name); this.cache.delete(name); }
  list(prefix = "") {
    return this.sql.exec("SELECT DISTINCT name FROM files WHERE substr(name, 1, ?) = ? ORDER BY name", prefix.length, prefix)
      .toArray().map((r) => r.name as string);
  }
  inventory() {
    const files = this.sql.exec("SELECT name, SUM(LENGTH(data)) AS bytes FROM files GROUP BY name").toArray()
      .map((r) => ({ name: r.name as string, bytes: Number(r.bytes) }));
    const logs = this.sql.exec("SELECT name, SUM(LENGTH(line) + 1) AS bytes FROM lines GROUP BY name").toArray()
      .map((r) => ({ name: r.name as string, bytes: Number(r.bytes) }));
    return [...files, ...logs];
  }
  appendLine(name: string, line: string) { this.sql.exec("INSERT INTO lines (name, line) VALUES (?, ?)", name, line); }
  tailLines(name: string, n: number) {
    return this.sql.exec("SELECT line FROM lines WHERE name = ? ORDER BY seq DESC LIMIT ?", name, n).toArray()
      .map((r) => r.line as string).reverse();
  }
  allLines(name: string) {
    return this.sql.exec("SELECT line FROM lines WHERE name = ? ORDER BY seq", name).toArray().map((r) => r.line as string);
  }
  clearLines(name: string) { this.sql.exec("DELETE FROM lines WHERE name = ?", name); }
  wipe() { this.sql.exec("DELETE FROM files"); this.sql.exec("DELETE FROM lines"); this.cache.clear(); }
}
