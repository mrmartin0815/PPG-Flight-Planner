"""Erzeugt data/airfields.json aus den OurAirports-Daten (gemeinfrei).

Aufruf: python3 tools/build-airfields.py airports.csv runways.csv
Quelle: https://github.com/davidmegginson/ourairports-data
"""
import csv
import json
import pathlib
import re
import sys

GRASS = re.compile(r"gras|turf|grs|soil|dirt|earth|sod|^\s*(g|gre)\s*$", re.I)
# Europa samt Randgebieten; OurAirports führt Zypern und die Türkei teils unter Asien.
EXTRA = {"CY", "TR", "GE"}


def main(airports, runways):
    surfaces = {}
    with open(runways, encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if r["closed"] != "1":
                surfaces.setdefault(r["airport_ref"], []).append(r["surface"])
    out = []
    with open(airports, encoding="utf-8") as f:
        for a in csv.DictReader(f):
            if a["continent"] != "EU" and a["iso_country"] not in EXTRA:
                continue
            kind = a["type"]
            if kind == "closed":
                continue
            if kind == "large_airport":
                t = "L"
            elif kind == "medium_airport":
                t = "M"
            elif kind == "heliport":
                t = "H"
            elif kind == "small_airport":
                s = surfaces.get(a["id"], [])
                t = "G" if s and all(GRASS.search(x) for x in s) else "S"
            else:
                t = "O"
            code = a["icao_code"] or a["gps_code"] or a["ident"]
            elev = round(int(a["elevation_ft"]) * 0.3048) if a["elevation_ft"] else None
            out.append([code, a["name"], round(float(a["latitude_deg"]), 5),
                        round(float(a["longitude_deg"]), 5), t, elev,
                        a["iso_country"], a["municipality"]])
    out.sort(key=lambda x: (x[6] != "DE", x[6], x[0]))
    target = pathlib.Path(__file__).resolve().parent.parent / "data" / "airfields.json"
    target.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(len(out), "Plätze")


if __name__ == "__main__":
    main(*sys.argv[1:3])
