// Port of schedule_extractor/roster_extractor.py (blocked-roster layout).
import {
  OFFSET_LEVEL, applyTriageWeeklyAdjustment, decode, fillKey, isGreenFill, isKnown, shiftWindow,
  pyStrip, pyWeekday,
} from "./definitions";
import type { Cell, Sheet } from "./xlsx";

const CODE_RE = /^[A-Za-z*]{1,3}$/;
const COUNTED_CODE_RE = /^([A-Za-z]{1,4})\s*(\d{1,2})$/;
const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const MONTH_NAME_RE = /(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/i;
const DOW_LETTERS: Record<string, number[]> = {
  M: [0], T: [1], W: [2], TH: [3], F: [4], S: [5, 6], SA: [5], SU: [6],
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

/** python str(value) for a cell value */
export function pyStr(cell: Cell | null | undefined): string {
  if (!cell || cell.value === null) return "None";
  const v = cell.value;
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number") {
    if (!cell.isInt && Number.isInteger(v)) return v.toFixed(1);
    return String(v);
  }
  return v;
}

const isEmpty = (c: Cell) => c.value === null || c.value === "";

function isCode(text: string): boolean {
  const s = pyStrip(text);
  return CODE_RE.test(s) || isKnown(s);
}

function stripCounter(text: string): [string | null, string | null] {
  const m = COUNTED_CODE_RE.exec(pyStrip(text));
  if (m && isKnown(m[1])) return [m[1], m[2]];
  return [null, null];
}

function parseNo(text: string): [boolean, string | null] {
  const s = pyStrip(text).toLowerCase();
  if (s === "no") return [true, null];
  if (s.startsWith("no ")) {
    const remainder = pyStrip(pyStrip(text).slice(3));
    return [true, remainder ? remainder : null];
  }
  return [false, null];
}

function parseStartMonthYear(title: string, defaultYear: number): [number, number, boolean, boolean] {
  const text = pyStrip(title || "");
  const m = MONTH_NAME_RE.exec(text);
  const month = m ? MONTHS[m[1].toLowerCase()] : 1;
  const y = /,\s*'?(\d{2,4})\b/.exec(text) ?? /(\d{4})\s*$/.exec(text);
  let year = defaultYear, foundYear = false;
  if (y) {
    const raw = parseInt(y[1], 10);
    const candidate = raw < 100 ? raw + 2000 : raw;
    if (candidate >= 1900 && candidate <= 2200) { year = candidate; foundYear = true; }
  }
  return [month, year, !!m, foundYear];
}

function periodTitle(ws: Sheet): [string, string] {
  for (const cell of ws.rowCells(1)) {
    const v = cell.value;
    if (typeof v === "string" && MONTH_NAME_RE.test(v) && /\d/.test(v)) return [pyStrip(v), "row 1"];
  }
  return [ws.title || "", "sheet name"];
}

const pad = (n: number) => String(n).padStart(2, "0");
function daysInMonth(y: number, m: number) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }

type DayCols = [number, number][];

function weekdayMatch(axis: Map<number, string>, dow: Map<number, string>): [number, number] {
  let matches = 0, comparable = 0;
  for (const [col, iso] of axis) {
    const letter = dow.get(col);
    const wanted = letter !== undefined ? DOW_LETTERS[pyStrip(letter).toUpperCase()] : undefined;
    if (!wanted) continue;
    comparable++;
    if (wanted.includes(pyWeekday(iso))) matches++;
  }
  return [matches, comparable];
}

function dateColumns(ws: Sheet, headerRow = 2): DayCols {
  const cols: DayCols = [];
  for (const cell of ws.rowCells(headerRow)) {
    const v = cell.value;
    if (typeof v === "number") {
      if (Number.isInteger(v) && v >= 1 && v <= 31) cols.push([cell.column, v]);
    } else if (typeof v === "string" && /^\d+$/.test(pyStrip(v)) && +pyStrip(v) >= 1 && +pyStrip(v) <= 31) {
      cols.push([cell.column, parseInt(pyStrip(v), 10)]);
    }
  }
  return cols;
}

function dowRow(ws: Sheet, dayCols: DayCols, headerRow = 3): Map<number, string> {
  const wanted = new Set(dayCols.map(([c]) => c));
  const out = new Map<number, string>();
  for (const cell of ws.rowCells(headerRow)) {
    if (wanted.has(cell.column) && !isEmpty(cell)) out.set(cell.column, pyStr(cell));
  }
  return out;
}

function dowColumns(ws: Sheet, headerRow = 3): number[] {
  return ws.rowCells(headerRow)
    .filter((cell) => pyStrip(pyStr(cell)).toUpperCase() in DOW_LETTERS)
    .map((c) => c.column);
}

function buildDateAxis(dayCols: DayCols, startMonth: number, startYear: number): Map<number, string> {
  const axis = new Map<number, string>();
  let month = startMonth, year = startYear;
  let prev: number | null = null;
  for (const [col, day] of dayCols) {
    if (prev !== null && day < prev) {
      month += 1;
      if (month > 12) { month = 1; year += 1; }
    }
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
      throw new RangeError("day is out of range for month");
    }
    axis.set(col, `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}`);
    prev = day;
  }
  return axis;
}

function tryDateAxis(dayCols: DayCols, month: number, year: number) {
  try { return buildDateAxis(dayCols, month, year); } catch { return null; }
}

function resolveDateAxis(ws: Sheet, dayCols: DayCols, defaultYear: number, warnings: string[]):
  [Map<number, string>, string, number, number] {
  const [title, source] = periodTitle(ws);
  const [month, year, foundMonth, foundYear] = parseStartMonthYear(title, defaultYear);
  const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`; // python repr, close enough
  if (!foundMonth) {
    warnings.push(`could not read a month from the title ${q(title)} (${source}); assuming January — check the date range`);
  }
  const dow = dowRow(ws, dayCols);
  const candidates = [-2, -1, 0, 1, 2].map((d) => year + d)
    .sort((a, b) => Math.abs(a - year) - Math.abs(b - year)); // stable
  const axis = tryDateAxis(dayCols, month, year);
  let matches = 0, comparable = 0;
  if (axis !== null) {
    [matches, comparable] = weekdayMatch(axis, dow);
    if (!comparable || matches === comparable) return [axis, title, month, year];
  } else {
    warnings.push(`${q(title)} (${source}) gives ${month}/${year}, which cannot hold the day numbers in the DATE row`);
  }
  if (!foundYear || axis === null) {
    for (const candidate of candidates) {
      if (candidate === year) continue;
      const alt = tryDateAxis(dayCols, month, candidate);
      if (alt === null) continue;
      const [am, ac] = weekdayMatch(alt, dow);
      if (ac && am === ac) {
        warnings.push(`title ${q(title)} (${source}) states no usable year; the DAY row matches ${candidate}, using that instead of ${year}`);
        return [alt, title, month, candidate];
      }
    }
  }
  if (axis === null) return [buildDateAxis(dayCols, 1, year), title, 1, year];
  warnings.push(`date axis disagrees with the DAY row (${matches}/${comparable} columns match) — check the month and year in the title ${q(title)} (${source})`);
  return [axis, title, month, year];
}

function columnBaselineFills(ws: Sheet, dateCols: Set<number>, rows: number[]): Map<number, string | null> {
  const baseline = new Map<number, string | null>();
  for (const col of dateCols) {
    const counts = new Map<string | null, number>();
    let total = 0;
    for (const r of rows) {
      const cell = ws.cell(r, col);
      if (!isEmpty(cell)) continue;
      total++;
      const key = fillKey(cell);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (!counts.size) { baseline.set(col, null); continue; }
    let top: string | null = null, topN = -1;
    for (const [k, n] of counts) if (n > topN) { top = k; topN = n; } // first max wins, like python max()
    baseline.set(col, topN * 2 > total ? top : null);
  }
  return baseline;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function extractRoster(ws: Sheet, opts: { defaultYear?: number; firstBlockRow?: number; blockSize?: number } = {}): Json {
  const defaultYear = opts.defaultYear ?? 2026;
  const firstBlockRow = opts.firstBlockRow ?? 4;
  const blockSize = opts.blockSize ?? 3;
  const warnings: string[] = [];
  const dayCols = dateColumns(ws);
  if (!dayCols.length) {
    return { sheet: ws.title, people: [], notes: [], warnings: ["no date header (row 2) found"] };
  }
  const dowCols = dowColumns(ws);
  if (dowCols.length > dayCols.length) {
    warnings.push(
      `the DATE row has ${dayCols.length} day numbers but the DAY row spans ${dowCols.length} columns — ` +
      `${dowCols.length - dayCols.length} dates were skipped. If the workbook was re-saved by a tool that ` +
      "doesn't evaluate formulas, open it in Excel and save again");
  }
  const [dateAxis, title] = resolveDateAxis(ws, dayCols, defaultYear, warnings);
  const lastDateCol = Math.max(...dayCols.map(([c]) => c));
  const dateColSet = new Set(dayCols.map(([c]) => c));
  const maxRow = ws.maxRow;

  let lastPersonTop = firstBlockRow;
  for (let r0 = firstBlockRow; r0 <= maxRow; r0 += blockSize) {
    const c = ws.cell(r0, 1);
    if (!isEmpty(c) && !pyStr(c).includes(":")) lastPersonTop = r0;
  }
  const scanEnd = lastPersonTop + blockSize - 1;
  const baselineRows: number[] = [];
  for (let r = firstBlockRow; r <= scanEnd; r++) baselineRows.push(r);
  const baselineFills = columnBaselineFills(ws, dateColSet, baselineRows);

  const people: Json[] = [];
  for (let row = firstBlockRow; row <= scanEnd; row += blockSize) {
    const nameCell = ws.cell(row, 1);
    const name = isEmpty(nameCell) ? null : pyStr(nameCell);
    const blockRows: number[] = [];
    for (let r = row; r < Math.min(row + blockSize, scanEnd + 1); r++) blockRows.push(r);
    const contact = blockRows.slice(1)
      .filter((r) => !isEmpty(ws.cell(r, 1)))
      .map((r) => pyStrip(pyStr(ws.cell(r, 1))));

    const records: { date: string; offset: number; code: string; cell: Cell }[] = [];
    const unavailableDates = new Set<string>();
    const notes: Json[] = [];
    blockRows.forEach((r, offset) => {
      for (const cell of ws.rowCells(r)) {
        if (isEmpty(cell)) continue;
        const text = pyStrip(pyStr(cell));
        if (!text) continue;
        const c = cell.column;
        if (dateColSet.has(c)) {
          const date = dateAxis.get(c)!;
          const [isNo, affected] = parseNo(text);
          const [counted] = stripCounter(text);
          if (isNo) {
            unavailableDates.add(date);
            if (affected && isCode(affected)) records.push({ date, offset, code: affected, cell });
          } else if (isCode(text)) {
            records.push({ date, offset, code: text, cell });
          } else if (counted) {
            records.push({ date, offset, code: counted, cell });
            notes.push({ date, text });
          } else {
            notes.push({ date, text });
          }
        } else if (c > lastDateCol) {
          notes.push({ date: null, text });
        }
      }
    });

    const dayRow = blockRows[0];
    const midRow = blockRows.length > 1 ? blockRows[1] : null;
    const offsetsByDate = new Map<string, Set<number>>();
    const colsByDate = new Map<string, number>();
    const dayCodeByDate = new Map<string, string>();
    for (const { date, offset, code, cell } of records) {
      if (!offsetsByDate.has(date)) offsetsByDate.set(date, new Set());
      offsetsByDate.get(date)!.add(offset);
      colsByDate.set(date, cell.column);
      if (offset === 0) dayCodeByDate.set(date, code);
    }
    const marked = (r: number, col: number): string | null => {
      const key = fillKey(ws.cell(r, col));
      return key === (baselineFills.get(col) ?? null) ? null : key;
    };
    const splitDates = new Set<string>();
    const sameBoxDates = new Set<string>();
    for (const [date, offs] of offsetsByDate) {
      const col = colsByDate.get(date)!;
      const dayFill = marked(dayRow, col);
      const midFill = midRow !== null ? marked(midRow, col) : null;
      const sameBox = dayFill !== null && midFill === dayFill;
      if (sameBox) sameBoxDates.add(date);
      const dayCode = dayCodeByDate.get(date);
      if (!dayCode || decode(dayCode).category !== "location") continue;
      const centerBar = midFill !== null && midFill !== dayFill;
      if (centerBar || (offs.has(0) && offs.has(1) && !sameBox)) splitDates.add(date);
    }

    const shifts: Json[] = [];
    for (const { date, offset, code, cell } of records) {
      if (offset === 1 && sameBoxDates.has(date) && !splitDates.has(date)) {
        notes.push({ date, text: code });
        continue;
      }
      const shiftType = OFFSET_LEVEL[offset] ?? "night";
      const info = decode(code);
      const [start, end, crosses] = shiftWindow(code, shiftType, splitDates.has(date));
      const shift: Json = {
        date, code, shift_type: shiftType, category: info.category, meaning: info.meaning,
        start, end, crosses_midnight: crosses, available: !unavailableDates.has(date),
      };
      if (splitDates.has(date) && (offset === 0 || offset === 1)) shift.split_day = true;
      if (pyStrip(code).toUpperCase() === "V") {
        shift.approved = fillKey(cell) !== (baselineFills.get(cell.column) ?? null) && isGreenFill(cell);
      }
      shifts.push(shift);
    }
    applyTriageWeeklyAdjustment(shifts);

    const unavailable = [...unavailableDates].sort().map((d) => ({ date: d, reason: "not available / out sick" }));
    const hasContent = !!name || shifts.length || notes.length || unavailable.length;
    if (hasContent) {
      const entry: Json = {
        name: name !== null ? pyStrip(name) : null,
        contact,
        shifts: shifts.sort((a, b) => cmp(a.date, b.date) || cmp(a.shift_type, b.shift_type) || cmp(a.code, b.code)),
        unavailable,
        notes,
      };
      if (entry.name === null) warnings.push(`block at row ${row} has no name in column A`);
      people.push(entry);
    }
  }

  return {
    sheet: ws.title,
    title,
    date_range: { start: dateAxis.get(dayCols[0][0]), end: dateAxis.get(dayCols[dayCols.length - 1][0]) },
    people,
    warnings,
  };
}
