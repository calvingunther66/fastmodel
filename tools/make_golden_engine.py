"""Golden fixtures for the Worker's engine modules (coverage, validate, generator,
forecast, diff, exports, ical, apply_overrides/apply_swaps). Inputs are derived from
the roster goldens produced by make_golden.py; expected outputs come from the Python
code in server/. Run from the repo root:  python tools/make_golden_engine.py
"""
import copy
import datetime as dt
import json
import random
from pathlib import Path

from server.coverage import apply_overrides, apply_swaps, propose
from server.diff import diff_schedules
from server.exports import person_csv, schedule_csv
from server.forecast import forecast
from server.generator import generate
from server.ical import build_ics
from server.validate import summarize, validate_schedule
from schedule_extractor.definitions import canonical_code

FIX = Path("worker/test/fixtures")
CLINICS = ["BC", "HC", "CNV", "VLJ", "MC", "MOS", "T", "APP", "RB", "ENC", "NTAS"]


def quals_for(rnd, names):
    out = {}
    for n in names:
        out[n.upper()] = {
            "clinics": {canonical_code(c) for c in rnd.sample(CLINICS, rnd.randint(0, 6))},
            "works_nights": rnd.random() < .6,
            "employment": rnd.choice(["career", "per_diem"]),
            "seniority": rnd.random() < .3,
        }
    return out


def ser(o):
    if isinstance(o, dict):
        return {k: ser(v) for k, v in o.items()}
    if isinstance(o, (set, frozenset)):
        return {"__set__": sorted(o)}
    if isinstance(o, (list, tuple)):
        return [ser(v) for v in o]
    return o


def rand_stats(rnd, names):
    stats = {"work": {}, "covers": {}, "periods": 2}
    for n in names:
        if rnd.random() < .7:
            stats["work"][n] = {"by_code": {c: rnd.randint(0, 9) for c in rnd.sample(CLINICS, 3)},
                                "by_type": {"day": rnd.randint(0, 20), "night": rnd.randint(0, 12)},
                                "total": rnd.randint(1, 40)}
        if rnd.random() < .6:
            stats["covers"][n] = {"count": rnd.randint(0, 7),
                                  "by_code": {c: rnd.randint(0, 4) for c in rnd.sample(CLINICS, 2)},
                                  "by_type": {"day": rnd.randint(0, 3)}}
    return stats


def main():
    cases = []
    index = json.loads((FIX / "index.json").read_text())
    for fi, name in enumerate(index):
        data = json.loads((FIX / name.replace(".xlsx", ".json")).read_text())
        for sheet, sched in data.items():
            if "__error__" in sched or not sched.get("people"):
                continue
            rnd = random.Random(fi * 7 + len(sheet))
            names = [p["name"] for p in sched["people"] if p.get("name")]
            if not names:
                continue
            case = {"fixture": name, "sheet": sheet, "schedule": sched}
            roster = quals_for(rnd, names) if rnd.random() < .7 else None
            prefs = {n: {"no_weekdays": rnd.sample(range(7), rnd.randint(0, 3)),
                         "prefer_nights": rnd.random() < .3} for n in names if rnd.random() < .5}
            stats = rand_stats(rnd, names)
            case["roster"] = ser(roster) if roster else None
            case["prefs"] = prefs
            case["stats"] = stats

            # validate (+ summary)
            iss = validate_schedule(sched, roster=roster, prefs=prefs)
            case["validate"] = {"issues": iss, "summary": summarize(iss)}
            iss2 = validate_schedule(sched, roster=roster, prefs=prefs,
                                     minimums={("BC", "day"): 2, ("HC", "night"): 1})
            case["validate_min"] = iss2

            # proposals for up to 3 worked shifts
            worked = [(p["name"], s) for p in sched["people"] if p.get("name")
                      for s in p["shifts"] if s.get("category") == "location"]
            rnd.shuffle(worked)
            props = []
            for who, s in worked[:3]:
                offered = {n for n in names if rnd.random() < .3}
                fw = rnd.choice([0.0, 0.25, 0.5, 0.8, 1.0])
                use_stats = stats if rnd.random() < .8 else None
                r = propose(sched, who, s["date"], s["shift_type"], offered=offered,
                            stats=use_stats, fairness_weight=fw, roster=roster)
                props.append({"args": [who, s["date"], s["shift_type"]], "offered": sorted(offered),
                              "fw": fw, "stats": use_stats is not None, "out": r})
            case["propose"] = props

            # overrides + swaps
            callouts = []
            for who, s in worked[:4]:
                callouts.append({"name": who, "date": s["date"], "shift_type": s["shift_type"],
                                 "code": s["code"] if rnd.random() < .5 else None,
                                 "reason": rnd.choice(["out sick", "called out"]),
                                 "covered_by": rnd.choice([None] + names)})
            case["callouts"] = callouts
            ov = apply_overrides(sched, callouts)
            case["overrides"] = ov
            swaps = []
            if len(worked) >= 2:
                (a, sa), (b, sb) = worked[0], worked[1]
                swaps.append({"id": "s1", "status": "approved", "a_person": a, "a_date": sa["date"],
                              "a_type": sa["shift_type"], "b_person": b, "b_date": sb["date"],
                              "b_type": sb["shift_type"]})
                swaps.append({"id": "s2", "status": "proposed", "a_person": b, "a_date": sb["date"],
                              "a_type": sb["shift_type"], "b_person": a, "b_date": sa["date"],
                              "b_type": sa["shift_type"]})
            case["swaps"] = swaps
            case["swapped"] = apply_swaps(copy.deepcopy(sched), swaps)

            # forecast
            dr = sched.get("date_range") or {}
            today = dr.get("start") or "2026-01-01"
            case["forecast"] = {"today": today, "out": forecast(ov, roster=roster, today=today)}

            # diff vs perturbed
            other = copy.deepcopy(sched)
            for p in other["people"]:
                for s in p["shifts"]:
                    if rnd.random() < .1:
                        s["code"] = rnd.choice(CLINICS)
                if rnd.random() < .2 and p["shifts"]:
                    p["shifts"].pop()
                if rnd.random() < .2:
                    p["shifts"].append({"date": "2030-01-0%d" % rnd.randint(1, 9), "code": "BC",
                                        "shift_type": "day"})
            if rnd.random() < .3:
                other["people"].append({"name": "NEWBIE", "shifts": [
                    {"date": "2030-01-01", "code": "HC", "shift_type": "night"}]})
            case["diff"] = {"other": other, "out": diff_schedules(sched, other)}

            # csv
            case["csv"] = schedule_csv(ov)
            case["person_csv"] = {n: person_csv(ov, n) for n in names[:2]}
            case["person_csv_missing"] = person_csv(ov, "NOBODY")

            # generator
            if dr.get("start"):
                s0 = dt.date.fromisoformat(dr["start"])
                end = (s0 + dt.timedelta(days=rnd.choice([6, 13, 27]))).isoformat()
                gq = quals_for(rnd, names + ["EXTRA, A", "EXTRA, B"])
                unavailable = {n.upper(): {(s0 + dt.timedelta(days=rnd.randint(0, 6))).isoformat()
                                           for _ in range(3)} for n in names if rnd.random() < .4}
                debt = {n.upper(): rnd.randint(1, 9) for n in names if rnd.random() < .4}
                gprefs = {n.title(): {"no_weekdays": rnd.sample(range(7), 2), "prefer_nights": True}
                          for n in names[:2]}
                out = generate(dr["start"], end, gq, prefs=gprefs, stats=stats,
                               unavailable=unavailable, debt=debt)
                case["generate"] = {"start": dr["start"], "end": end, "quals": ser(gq),
                                    "prefs": gprefs, "unavailable": ser(unavailable), "debt": debt,
                                    "out": out}

            # ics
            for who in names[:2]:
                person = next(p for p in ov["people"] if p["name"] == who)
                for rem in (0, 30):
                    case.setdefault("ics", []).append({
                        "name": who, "shifts": person["shifts"], "reminder": rem,
                        "tz": rnd.choice(["America/Los_Angeles", "America/New_York", "UTC"]),
                    })
                    case["ics"][-1]["out"] = build_ics(who, person["shifts"], case["ics"][-1]["tz"],
                                                       reminder_minutes=rem).decode("utf-8")
            cases.append(case)
    cases = cases[::3]
    out = FIX / "engine.json"
    out.write_text(json.dumps(cases, default=str))
    print("cases", len(cases), "bytes", out.stat().st_size)


if __name__ == "__main__":
    main()
