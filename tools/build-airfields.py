"""Erzeugt data/airfields.json aus openAIP (Grundlage) und OurAirports (Ergänzung).

Aufruf: python3 tools/build-airfields.py airports.csv openaip-ordner
  airports.csv:   https://github.com/davidmegginson/ourairports-data (gemeinfrei)
  openaip-ordner: {land}_apt.geojson aus https://s3.openaip.net/openaip-system-exports/ (CC BY-NC 4.0)
Lizenz des Ergebnisses: siehe data/LICENSE.md
"""
import csv
import difflib
import json
import math
import pathlib
import re
import sys
import unicodedata

# Europa samt Randgebieten; OurAirports führt Zypern und die Türkei teils unter Asien.
EXTRA = {"CY", "TR", "GE"}
# openAIP-Typen: 0/9 Flughafen, 1 Segelflug, 2 ziviler Flugplatz, 3 international, 4/7 Heliport,
# 5 Militär, 6 UL, 8 geschlossen, 10 Wasser, 11/12 Landestreifen, 13 Altiport
HELI, CLOSED, WATER, BIG, MEDIUM, GRASS = (4, 7), 8, 10, 3, (0, 5, 9), 2
RANK = "LMSG"
DEAD = re.compile(r"\b(closed|abandoned|disused|defunct|former|ehemalig\w*|geschlossen)\b", re.I)
FILLER = re.compile(r"\b(airport|airfield|aerodrome|airstrip|heliport|helipad|air ?base|flugplatz|segelflug\w*|ul|field)\b")


def km(a, b):
    return 111.2 * math.hypot(a["lat"] - b["lat"], (a["lon"] - b["lon"]) * math.cos(math.radians(a["lat"])))


def plain(name):
    s = unicodedata.normalize("NFKD", name.lower()).encode("ascii", "ignore").decode()
    return " ".join(re.findall(r"[a-z0-9]+", FILLER.sub(" ", s)))


def similar(a, b):
    x, y = plain(a), plain(b)
    return bool(x and y) and (difflib.SequenceMatcher(None, x, y).ratio() > 0.75 or x in y.split() or y in x.split())


def nice(name):
    """openAIP schreibt Namen in Großbuchstaben."""
    if name != name.upper():
        return name
    return re.sub(r"[^\W\d_]+", lambda m: m[0] if m[0] in ("UL", "ULM", "II", "III") else m[0].capitalize(), name)


def read_ourairports(path):
    out = []
    with open(path, encoding="utf-8") as f:
        for a in csv.DictReader(f):
            if a["continent"] != "EU" and a["iso_country"] not in EXTRA:
                continue
            out.append({
                "kind": a["type"], "name": a["name"], "lat": float(a["latitude_deg"]), "lon": float(a["longitude_deg"]),
                "codes": {c for c in (a["icao_code"], a["gps_code"], a["ident"]) if c},
                "code": a["icao_code"] or a["gps_code"] or a["ident"],
                "elev": round(int(a["elevation_ft"]) * 0.3048) if a["elevation_ft"] else None,
                "country": a["iso_country"], "town": a["municipality"],
                "heli": a["type"] == "heliport", "closed": a["type"] == "closed" or bool(DEAD.search(a["name"])),
            })
    return out


def read_openaip(folder):
    out = []
    for path in sorted(pathlib.Path(folder).glob("*_apt.geojson")):
        for x in json.loads(path.read_text(encoding="utf-8"))["features"]:
            p = x["properties"]
            lon, lat = x["geometry"]["coordinates"][:2]
            surfaces = [r.get("surface", {}).get("mainComposite") for r in p.get("runways", [])]
            surfaces = [s for s in surfaces if s not in (None, 22)]
            elev = p.get("elevation", {}).get("value")
            icao = p.get("icaoCode") or ""
            out.append({
                "type": p["type"], "name": p["name"].strip(), "lat": lat, "lon": lon,
                "codes": {c for c in (icao, p.get("altIdentifier")) if c},
                "icao": icao, "code": icao or p.get("altIdentifier") or "",
                "elev": None if elev is None else round(elev),
                "country": p.get("country") or path.name[:2].upper(), "town": "",
                "heli": p["type"] in HELI, "closed": p["type"] == CLOSED or bool(DEAD.search(p["name"])),
                "grass": bool(surfaces) and all(s == GRASS for s in surfaces),
            })
    return out


def match(base, extra):
    """Ordnet jedem openAIP-Platz höchstens einen OurAirports-Platz zu: Kennung, sonst Lage und Name."""
    used = set()

    def pair(a, o):
        a["oa"] = o
        used.add(id(o))

    codes = {}
    for o in extra:
        for c in o["codes"]:
            # ein offener Platz geht vor einem geschlossenen mit derselben Kennung
            if c not in codes or codes[c]["closed"]:
                codes[c] = o
    for a in base:
        for c in a["codes"]:
            o = codes.get(c)
            if o and id(o) not in used and km(a, o) < 10:
                pair(a, o)
                break
    grid = {}
    for o in extra:
        grid.setdefault((int(o["lat"] * 10), int(o["lon"] * 10)), []).append(o)

    def near(a):
        i, j = int(a["lat"] * 10), int(a["lon"] * 10)
        return [o for x in (-1, 0, 1) for y in (-2, -1, 0, 1, 2) for o in grid.get((i + x, j + y), [])]

    found = []
    for n, a in enumerate(base):
        if "oa" in a:
            continue
        for o in near(a):
            d = km(a, o)
            # Heliports liegen oft dicht neben Plätzen: nur Gleiches mit Gleichem, und enger
            if a["heli"] == o["heli"] and (d < (0.5 if a["heli"] else 1.5) or d < 5 and similar(a["name"], o["name"])):
                found.append((o["closed"], d, n, o))
    for _, _, n, o in sorted(found, key=lambda x: x[:3]):
        if "oa" not in base[n] and id(o) not in used:
            pair(base[n], o)
    # Was übrig ist und am selben Ort oder gleichnamig nebenan liegt, wäre ein doppelter Punkt
    rest = []
    bases = {}
    for a in base:
        bases.setdefault((int(a["lat"] * 10), int(a["lon"] * 10)), []).append(a)
    for o in extra:
        if id(o) in used:
            continue
        i, j = int(o["lat"] * 10), int(o["lon"] * 10)
        twin = any(a["heli"] == o["heli"] and (km(a, o) < (0.2 if o["heli"] else 0.8) or km(a, o) < 3 and similar(a["name"], o["name"]))
                   for x in (-1, 0, 1) for y in (-1, 0, 1) for a in bases.get((i + x, j + y), []))
        if not twin:
            rest.append(o)
    return rest


def kind(a, o):
    """L große, M mittlere, S kleine Flugplätze, G Graspisten, H Heliports, O Sonstige."""
    if a is None:
        k = o["kind"]
        return {"large_airport": "L", "medium_airport": "M", "heliport": "H", "small_airport": "S"}.get(k, "O")
    if a["heli"]:
        return "H"
    if a["type"] == WATER:
        return "O"
    if o and o["kind"] in ("large_airport", "medium_airport"):
        return o["kind"][0].upper()
    if a["type"] == BIG:
        return "L"
    if a["type"] in MEDIUM:
        return "M"
    return "G" if a["grass"] else "S"


def row(code, name, p, t, elev, country, town):
    return [code, name, round(p["lat"], 5), round(p["lon"], 5), t, elev, country, town]


def main(airports, openaip):
    extra, base = read_ourairports(airports), read_openaip(openaip)
    # geschlossene openAIP-Plätze nehmen ihren OurAirports-Eintrag mit
    rest = match(base, extra)
    out = []
    for a in base:
        if a["closed"]:
            continue
        o = a.get("oa")
        if o and o["closed"]:
            o = None
        t = kind(a, o)
        if o:
            # Lage und Höhe von openAIP; Kennung, Name und Ort wie bisher (lesbarer, Suche und Favoriten)
            code = a["icao"] or o["code"]
            out.append(row(code, o["name"], a, t, a["elev"] if a["elev"] is not None else o["elev"], o["country"], o["town"]))
        else:
            out.append(row(a["code"], nice(a["name"]), a, t, a["elev"], a["country"], ""))
    both = sum(1 for a in base if "oa" in a and not a["closed"])
    only = len(out) - both
    added = [o for o in rest if not o["closed"]]
    out += [row(o["code"], o["name"], o, kind(None, o), o["elev"], o["country"], o["town"]) for o in added]
    out.sort(key=lambda x: (x[6] != "DE", x[6], x[0], x[1]))
    target = pathlib.Path(__file__).resolve().parent.parent / "data" / "airfields.json"
    target.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(len(out), "Plätze:", both, "in beiden,", only, "nur openAIP,", len(added), "nur OurAirports")


if __name__ == "__main__":
    main(*sys.argv[1:3])
