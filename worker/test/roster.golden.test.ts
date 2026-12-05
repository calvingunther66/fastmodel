import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkbook } from "../src/xlsx";
import { extractRoster } from "../src/roster_extractor";

const dir = join(import.meta.dirname, "fixtures");
const at = (f: string) => join(dir, f);
const index: string[] = JSON.parse(readFileSync(at("index.json"), "utf8"));

describe("roster parser matches the Python extractor", () => {
  for (const file of index) {
    it(file, () => {
      const wb = loadWorkbook(new Uint8Array(readFileSync(at(file))));
      const expected = JSON.parse(readFileSync(at(file.replace(".xlsx", ".json")), "utf8"));
      expect(wb.sheetnames).toEqual(Object.keys(expected));
      for (const ws of wb.worksheets) {
        expect(JSON.parse(JSON.stringify(extractRoster(ws)))).toEqual(expected[ws.title]);
      }
    });
  }
});
