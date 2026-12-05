/** Port of server/diff.py — schedule diffing. */
import { J, cmpStr } from "./util";

function slots(person: J): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of person?.shifts ?? []) {
    if (s.date && s.shift_type) out.set(`${s.date}\u0000${s.shift_type}`, String(s.code || "").toUpperCase());
  }
  return out;
}

export function diffSchedules(old: J, neu: J): J {
  const oldP: Record<string, J> = {}, newP: Record<string, J> = {};
  for (const p of old?.people ?? []) if (p.name) oldP[p.name] = p;
  for (const p of neu?.people ?? []) if (p.name) newP[p.name] = p;
  const names = [...new Set([...Object.keys(oldP), ...Object.keys(newP)])].sort(cmpStr);

  const people: J = {};
  let nAdd = 0, nRem = 0, nChg = 0;
  for (const name of names) {
    const o = slots(oldP[name] ?? {}), n = slots(newP[name] ?? {});
    const added: J[] = [], removed: J[] = [], changed: J[] = [];
    for (const slot of [...new Set([...o.keys(), ...n.keys()])].sort(cmpStr)) {
      const [date, stype] = slot.split("\u0000");
      if (n.has(slot) && !o.has(slot)) added.push({ date, shift_type: stype, code: n.get(slot) });
      else if (o.has(slot) && !n.has(slot)) removed.push({ date, shift_type: stype, code: o.get(slot) });
      else if (o.get(slot) !== n.get(slot)) changed.push({ date, shift_type: stype, from: o.get(slot), to: n.get(slot) });
    }
    if (added.length || removed.length || changed.length) {
      people[name] = { added, removed, changed };
      nAdd += added.length; nRem += removed.length; nChg += changed.length;
    }
  }
  return { people, summary: { people_affected: Object.keys(people).length, added: nAdd, removed: nRem, changed: nChg } };
}
