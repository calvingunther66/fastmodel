"""Generate fuzzed roster workbooks + the Python extractor's output, used as golden
fixtures by the Worker's (TypeScript) parser tests. Run from the repo root:
    python tools/make_golden.py
"""
import datetime as dt
import json
import random
from pathlib import Path

import openpyxl
from openpyxl.styles import PatternFill
from openpyxl.styles.colors import Color

from schedule_extractor.roster_extractor import extract_roster

OUT = Path("worker/test/fixtures")
OUT.mkdir(parents=True, exist_ok=True)

CODES = ["BC", "HC", "CNV", "CV", "VLJ", "MC", "MOS", "T", "APP", "RB", "ENC", "NTAS",
         "V", "R", "H", "A", "OK", "E", "NRP", "JD", "BDay", "bc", "x", "UL", "*"]
TITLES = ["June 21 - July 18, 26", "WorkingSept13 - Oct 10,  (4)", "Feb 22 - Mar 21, 28",
          "Dec 20 - Jan 16, 27", "Sheet1", "April 5 - May 2"]


def fill(rgb=None, theme=None, tint=0.0, indexed=None):
    if rgb:
        return PatternFill("solid", fgColor=rgb)
    if theme is not None:
        return PatternFill("solid", fgColor=Color(theme=theme, tint=tint))
    return PatternFill("solid", fgColor=Color(indexed=indexed))


def build(seed):
    rnd = random.Random(seed)
    wb = openpyxl.Workbook()
    ws = wb.active
    title = rnd.choice(TITLES)
    ws.title = title if seed % 2 else "Tab %d" % seed
    if seed % 2 == 0:
        ws.cell(1, 1, title)
    start = dt.date(2026, 6, 21) + dt.timedelta(days=rnd.randint(-200, 400))
    # snap to sunday for a realistic grid half the time
    if rnd.random() < .6:
        start -= dt.timedelta(days=(start.weekday() + 1) % 7)
    ndays = rnd.choice([14, 28, 28, 28])
    letters = {0: "M", 1: "T", 2: "W", 3: "Th", 4: "F", 5: "S", 6: "S"}
    for i in range(ndays):
        d = start + dt.timedelta(days=i)
        ws.cell(2, 2 + i, d.day)
        ws.cell(3, 2 + i, letters[d.weekday()])
    ws.cell(2, 1, "DATE"); ws.cell(3, 1, "DAY")
    weekend_fill = fill("FFE2EFDA")
    people = rnd.randint(1, 8)
    last = 1 + ndays
    for p in range(people):
        top = 4 + 3 * p
        if rnd.random() < .93:
            ws.cell(top, 1, "PERSON%d, X" % p)
        ws.cell(top + 1, 1, "C: 555-%04d" % rnd.randint(0, 9999))
        if rnd.random() < .5:
            ws.cell(top + 2, 1, "P: TXT")
        for i in range(ndays):
            col = 2 + i
            d = start + dt.timedelta(days=i)
            wk = d.weekday() >= 5
            for r in range(3):
                if wk:
                    ws.cell(top + r, col).fill = weekend_fill
            roll = rnd.random()
            if roll < .55:
                continue
            code = rnd.choice(CODES)
            kind = rnd.random()
            if kind < .55:       # plain day code
                ws.cell(top, col, code)
                if rnd.random() < .25:   # tall single box
                    f = fill(rnd.choice(["FFBDD7EE", "FFFFE699", "FFC6E0B4"]))
                    ws.cell(top, col).fill = f; ws.cell(top + 1, col).fill = f
                    if rnd.random() < .3:
                        ws.cell(top + 1, col, rnd.choice(["C", "HC", "x"]))
                elif rnd.random() < .12:  # coloured center bar
                    ws.cell(top + 1, col).fill = fill("FFFFC000")
                    ws.cell(top + 1, col, rnd.choice(CODES[:12]))
            elif kind < .75:     # night
                ws.cell(top + 2, col, code)
            elif kind < .83:     # mid only
                ws.cell(top + 1, col, code)
            elif kind < .9:
                ws.cell(top, col, rnd.choice(["no", "no BC", "No", "no  T", "no zz"]))
            elif kind < .95:
                ws.cell(top, col, rnd.choice(["BC6", "T 2", "HC12", "zz9", "long free text here"]))
            else:
                ws.cell(top, col, rnd.choice([3, 4.5, 7.0, True]))
            # vacation fill variants
            c = ws.cell(top, col)
            if str(c.value).strip().upper() == "V":
                c.fill = rnd.choice([fill("FF00B050"), fill("FFC6E0B4"), fill("FFFF0000"),
                                     fill(theme=9, tint=0.4), fill(indexed=17), weekend_fill])
        if rnd.random() < .5:
            ws.cell(top, last + 2, "note %d" % p)
        if rnd.random() < .2:
            ws.cell(top + 1, last + 1, "away")
    # legend / footer block that must not be parsed as people
    foot = 4 + 3 * people
    ws.cell(foot, 1, "KEY: BC = Birth Center")
    ws.cell(foot + 1, 1, "V = vacation")
    if rnd.random() < .3:
        ws2 = wb.create_sheet("Empty template")
        ws2.cell(2, 2, 5)
    return wb


def main():
    index = []
    for seed in range(60):
        wb = build(seed)
        path = OUT / f"roster_{seed:02d}.xlsx"
        wb.save(path)
        expected = {}
        for ws in openpyxl.load_workbook(path, data_only=True).worksheets:
            try:
                expected[ws.title] = extract_roster(ws)
            except Exception as exc:  # parity: the port must also raise
                expected[ws.title] = {"__error__": type(exc).__name__}
        (OUT / f"roster_{seed:02d}.json").write_text(json.dumps(expected, indent=1))
        index.append(path.name)
    (OUT / "index.json").write_text(json.dumps(index))
    print("wrote", len(index), "fixtures")


if __name__ == "__main__":
    main()
