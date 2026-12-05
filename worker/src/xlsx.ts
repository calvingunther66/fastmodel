// Minimal .xlsx reader for Workers (no DOM, no Node APIs). Mirrors what the Python
// parser reads through openpyxl(data_only=True): cached cell values, sheet order and
// names, and each cell's solid-fill colour (rgb / theme+tint / indexed).
import { unzipSync, strFromU8 } from "fflate";

export type CellValue = string | number | boolean | null;

export interface Fill {
  patternType: string | null;
  // colour kind as openpyxl reports it
  kind: "rgb" | "theme" | "indexed" | "auto" | null;
  rgb?: string;
  theme?: number;
  tint?: number;
  indexed?: number;
}

export interface Cell {
  row: number;
  column: number;
  value: CellValue;
  /** true when a numeric cell was written without a fractional part (python int) */
  isInt: boolean;
  fill: Fill | null;
}

export interface Sheet {
  title: string;
  maxRow: number;
  maxColumn: number;
  cells: Map<number, Map<number, Cell>>; // row -> col -> cell
  cell(row: number, col: number): Cell;
  /** existing cells of a row, ordered by column */
  rowCells(row: number): Cell[];
}

export interface Workbook {
  sheetnames: string[];
  worksheets: Sheet[];
  get(name: string): Sheet | undefined;
}

function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_m, e: string) => {
    switch (e) {
      case "lt": return "<";
      case "gt": return ">";
      case "amp": return "&";
      case "quot": return '"';
      case "apos": return "'";
    }
    return e[1] === "x"
      ? String.fromCodePoint(parseInt(e.slice(2), 16))
      : String.fromCodePoint(parseInt(e.slice(1), 10));
  });
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([\w:.-]+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag))) out[m[1]] = unescapeXml(m[2]);
  return out;
}

/** concatenated text of every <t> in a fragment (shared-string / inline-string body) */
function textOf(fragment: string): string {
  // drop phonetic runs
  const cleaned = fragment.replace(/<rPh[\s\S]*?<\/rPh>/g, "");
  let out = "";
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned))) out += unescapeXml(m[1] ?? "");
  return out;
}

export function colToNum(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

const BUILTIN_DATE_FMT = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

function isDateFormat(code: string): boolean {
  const c = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "").replace(/\\./g, "");
  return /[dmyhs]/i.test(c) && !/^(general|0|#)/i.test(c.trim());
}

function parseFill(xml: string): Fill {
  const pf = /<patternFill([^>]*?)(\/>|>([\s\S]*?)<\/patternFill>)/.exec(xml);
  if (!pf) return { patternType: null, kind: null };
  const a = attrs(pf[1]);
  const patternType = a.patternType ?? null;
  const fg = /<fgColor([^>]*?)\/?>/.exec(pf[3] ?? "");
  if (!fg) {
    // openpyxl's default Color(): rgb "00000000"
    return { patternType, kind: "rgb", rgb: "00000000" };
  }
  const c = attrs(fg[1]);
  if (c.rgb !== undefined) return { patternType, kind: "rgb", rgb: c.rgb };
  if (c.theme !== undefined) {
    return { patternType, kind: "theme", theme: parseInt(c.theme, 10),
      tint: c.tint !== undefined ? parseFloat(c.tint) : 0 };
  }
  if (c.indexed !== undefined) return { patternType, kind: "indexed", indexed: parseInt(c.indexed, 10) };
  if (c.auto !== undefined) return { patternType, kind: "auto" };
  return { patternType, kind: "rgb", rgb: "00000000" };
}

function resolvePath(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/");
  parts.pop();
  for (const seg of target.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

export function loadWorkbook(bytes: Uint8Array): Workbook {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes);
  } catch {
    throw new Error("not a valid .xlsx file");
  }
  const text = (path: string): string | null => {
    const f = files[path];
    return f ? strFromU8(f) : null;
  };

  const wbXml = text("xl/workbook.xml");
  if (!wbXml) throw new Error("not a valid .xlsx file (no workbook.xml)");
  const relsXml = text("xl/_rels/workbook.xml.rels") ?? "";
  const rels = new Map<string, string>();
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const a = attrs(m[1]);
    if (a.Id && a.Target) rels.set(a.Id, resolvePath("xl/workbook.xml", a.Target));
  }

  // shared strings
  const shared: string[] = [];
  const ssXml = text("xl/sharedStrings.xml");
  if (ssXml) {
    for (const m of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g)) shared.push(textOf(m[1] ?? ""));
  }

  // styles: cellXfs -> fill + date-ness
  const fills: Fill[] = [];
  const xfFill: number[] = [];
  const xfDate: boolean[] = [];
  const stylesXml = text("xl/styles.xml");
  if (stylesXml) {
    const customFmts = new Map<number, string>();
    for (const m of stylesXml.matchAll(/<numFmt\b([^>]*)\/?>/g)) {
      const a = attrs(m[1]);
      if (a.numFmtId) customFmts.set(parseInt(a.numFmtId, 10), a.formatCode ?? "");
    }
    const fillsBlock = /<fills\b[^>]*>([\s\S]*?)<\/fills>/.exec(stylesXml)?.[1] ?? "";
    for (const m of fillsBlock.matchAll(/<fill\b[^>]*>([\s\S]*?)<\/fill>|<fill\b[^>]*\/>/g)) fills.push(parseFill(m[1] ?? ""));
    const xfsBlock = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)?.[1] ?? "";
    for (const m of xfsBlock.matchAll(/<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/g)) {
      const a = attrs(m[1]);
      xfFill.push(a.fillId ? parseInt(a.fillId, 10) : 0);
      const fmtId = a.numFmtId ? parseInt(a.numFmtId, 10) : 0;
      xfDate.push(BUILTIN_DATE_FMT.has(fmtId) || (customFmts.has(fmtId) && isDateFormat(customFmts.get(fmtId)!)));
    }
  }

  const sheetsMeta: { name: string; path: string }[] = [];
  for (const m of wbXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const a = attrs(m[1]);
    const rid = a["r:id"];
    const path = rid ? rels.get(rid) : undefined;
    if (a.name && path) sheetsMeta.push({ name: a.name, path });
  }

  const worksheets: Sheet[] = sheetsMeta.map(({ name, path }) => {
    const xml = text(path) ?? "";
    return parseSheet(name, xml, shared, fills, xfFill, xfDate);
  });

  return {
    sheetnames: worksheets.map((w) => w.title),
    worksheets,
    get: (n) => worksheets.find((w) => w.title === n),
  };
}

function excelDateToString(serial: number): string {
  // Python str(datetime) form: "YYYY-MM-DD HH:MM:SS" (or just the date when no time part)
  const ms = Math.round((serial - 25569) * 86400000);
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  const date = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
  return `${date} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function parseSheet(title: string, xml: string, shared: string[], fills: Fill[],
                    xfFill: number[], xfDate: boolean[]): Sheet {
  const cells = new Map<number, Map<number, Cell>>();
  let maxRow = 0;
  let maxColumn = 0;

  const empty = (row: number, column: number): Cell =>
    ({ row, column, value: null, isInt: false, fill: null });

  const re = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const a = attrs(m[1]);
    const ref = /^([A-Z]+)(\d+)$/.exec(a.r ?? "");
    if (!ref) continue;
    const column = colToNum(ref[1]);
    const row = parseInt(ref[2], 10);
    const body = m[2] ?? "";
    const t = a.t ?? "n";
    const s = a.s !== undefined ? parseInt(a.s, 10) : 0;

    let value: CellValue = null;
    let isInt = false;
    const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1];
    if (t === "inlineStr") {
      value = textOf(/<is\b[^>]*>([\s\S]*?)<\/is>/.exec(body)?.[1] ?? "");
    } else if (v !== undefined) {
      const raw = unescapeXml(v);
      if (t === "s") value = shared[parseInt(raw, 10)] ?? null;
      else if (t === "str" || t === "e") value = raw;
      else if (t === "b") value = raw === "1";
      else if (raw !== "") {
        const num = Number(raw);
        if (Number.isFinite(num)) {
          if (xfDate[s]) value = excelDateToString(num);
          else { value = num; isInt = !/[.eE]/.test(raw); }
        }
      }
    }
    if (value === "") value = null;

    const fill = fills[xfFill[s] ?? 0] ?? null;
    let rowMap = cells.get(row);
    if (!rowMap) cells.set(row, (rowMap = new Map()));
    rowMap.set(column, { row, column, value, isInt, fill });
    if (row > maxRow) maxRow = row;
    if (column > maxColumn) maxColumn = column;
  }

  return {
    title, maxRow, maxColumn, cells,
    cell(row, col) { return cells.get(row)?.get(col) ?? empty(row, col); },
    rowCells(row) {
      const r = cells.get(row);
      return r ? [...r.values()].sort((x, y) => x.column - y.column) : [];
    },
  };
}
