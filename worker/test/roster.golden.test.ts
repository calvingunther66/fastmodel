import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadWorkbook } from "../src/xlsx";
import { extractRoster } from "../src/roster_extractor";

const dir = new URL("./fixtures/", import.meta.url);
const index: string[] = JSON.parse(readFileSync(new URL("index.json", dir), "utf8"));

describe("roster parser matches the Python extractor", () => {
  for (const file of index) {
    it(file, () => {
      const wb = loadWorkbook(new Uint8Array(readFileSync(new URL(file, dir))));
      const expected = JSON.parse(readFileSync(new URL(file.replace(".xlsx", ".json"), dir), "utf8"));
      expect(wb.sheetnames).toEqual(Object.keys(expected));
      for (const ws of wb.worksheets) {
        expect(JSON.parse(JSON.stringify(extractRoster(ws)))).toEqual(expected[ws.title]);
      }
    });
  }
});
