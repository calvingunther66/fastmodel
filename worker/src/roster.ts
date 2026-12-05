/** Port of server/roster.py — the staff roster. */
import { canonicalCode } from "./definitions";
import type { Files } from "./files";
import { J } from "./util";

const PLACEHOLDER = [
  { name: "DOE, JANE", clinics: ["BC", "HC", "CNV"], employment: "career", seniority: true, works_nights: false },
  { name: "SMITH, ALEX", clinics: ["BC", "T"], employment: "career", seniority: false, works_nights: true },
  { name: "LEE, SAM", clinics: ["HC", "MOS", "VLJ"], employment: "per_diem", seniority: false, works_nights: true },
  { name: "PATEL, RAVI", clinics: ["BC", "ENC"], employment: "career", seniority: true, works_nights: false },
  { name: "GARCIA, MARIA", clinics: ["CNV", "RB", "MOS"], employment: "per_diem", seniority: false, works_nights: true },
  { name: "NGUYEN, KIM", clinics: ["BC", "HC", "T", "CNV"], employment: "career", seniority: false, works_nights: true },
];
export const EMPLOYMENT = ["career", "per_diem"];

export class StaffRoster {
  private path = "roster.json";
  constructor(private files: Files) {
    if (!files.exists(this.path)) this.write({ staff: PLACEHOLDER, placeholder: true });
  }
  private read(): J { const t = this.files.readText(this.path); return t ? JSON.parse(t) : { staff: [], placeholder: true }; }
  private write(d: J) { this.files.writeText(this.path, JSON.stringify(d)); }

  list(): J[] { return this.read().staff ?? []; }
  isPlaceholder(): boolean { return Boolean(this.read().placeholder ?? false); }

  quals(): Record<string, J> {
    const out: Record<string, J> = {};
    for (const s of this.list()) {
      const name = String(s.name ?? "").trim();
      if (!name) continue;
      out[name.toUpperCase()] = {
        clinics: new Set((s.clinics ?? []).map((c: J) => canonicalCode(String(c)))),
        works_nights: Boolean(s.works_nights ?? true),
        employment: s.employment ?? "career",
        seniority: Boolean(s.seniority ?? false),
      };
    }
    return out;
  }

  engineQuals(): Record<string, J> | null { return this.isPlaceholder() ? null : this.quals(); }

  replace(staff: J[]): J[] {
    const clean: J[] = [];
    for (const s of staff) {
      if (!s.name) continue;
      clean.push({
        name: String(s.name).trim(),
        clinics: (s.clinics ?? []).map((c: J) => canonicalCode(String(c))),
        employment: EMPLOYMENT.includes(s.employment) ? s.employment : "career",
        seniority: Boolean(s.seniority),
        works_nights: Boolean(s.works_nights ?? true),
      });
    }
    this.write({ staff: clean, placeholder: false });
    return clean;
  }
}
