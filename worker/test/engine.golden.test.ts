import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyOverrides, applySwaps, propose } from "../src/coverage";
import { diffSchedules } from "../src/diff";
import { personCsv, scheduleCsv } from "../src/exports";
import { forecast } from "../src/forecast";
import { generate } from "../src/generator";
import { summarize, validateSchedule } from "../src/validate";
import { buildIcs } from "../src/ical";
import { deepCopy } from "../src/util";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
const cases: J[] = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "engine.json"), "utf8"));

/** {"__set__": [...]} -> Set, recursively */
function revive(o: J): J {
  if (Array.isArray(o)) return o.map(revive);
  if (o && typeof o === "object") {
    if ("__set__" in o) return new Set(o.__set__);
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, revive(v)]));
  }
  return o;
}
const plain = (x: J) => JSON.parse(JSON.stringify(x, (_k, v) => (v instanceof Set ? [...v].sort() : v)));

describe.each(cases.map((c, i) => [`${i} ${c.fixture} ${c.sheet}`, c]))("engines match Python: %s", (_n, c: J) => {
  const roster = revive(c.roster);

  it("validate", () => {
    const issues = validateSchedule(c.schedule, roster, c.prefs);
    expect({ issues, summary: summarize(issues) }).toEqual(c.validate);
    expect(validateSchedule(c.schedule, roster, c.prefs, [["BC", "day", 2], ["HC", "night", 1]])).toEqual(c.validate_min);
  });

  it("propose", () => {
    for (const p of c.propose) {
      const out = propose(c.schedule, p.args[0], p.args[1], p.args[2], new Set(p.offered),
        p.stats ? c.stats : null, p.fw, roster);
      expect(plain(out)).toEqual(p.out);
    }
  });

  it("overrides + swaps", () => {
    const ov = applyOverrides(c.schedule, c.callouts);
    expect(ov).toEqual(c.overrides);
    expect(applySwaps(deepCopy(c.schedule), c.swaps)).toEqual(c.swapped);
  });

  it("forecast", () => {
    expect(forecast(c.overrides, c.forecast.today, null, roster)).toEqual(c.forecast.out);
  });

  it("diff", () => {
    expect(diffSchedules(c.schedule, c.diff.other)).toEqual(c.diff.out);
  });

  it("csv", () => {
    expect(scheduleCsv(c.overrides)).toEqual(c.csv);
    for (const [n, v] of Object.entries(c.person_csv)) expect(personCsv(c.overrides, n)).toEqual(v);
    expect(personCsv(c.overrides, "NOBODY")).toBeNull();
  });

  it("generate", () => {
    if (!c.generate) return;
    const g = c.generate;
    const out = generate(g.start, g.end, revive(g.quals), {
      prefs: g.prefs, stats: c.stats, unavailable: revive(g.unavailable), debt: g.debt,
    });
    expect(out).toEqual(g.out);
  });

  it("ics", () => {
    for (const t of c.ics ?? []) {
      const strip = (s: string) => s.split("\r\n").filter((l) => !l.startsWith("DTSTAMP")).join("\r\n");
      expect(strip(buildIcs(t.name, t.shifts, t.tz, t.reminder, new Date()))).toEqual(strip(t.out));
    }
  });
});
