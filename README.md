# PPG Flight Planner

Routenplanung für Paramotorflüge: eine PWA in reinem HTML, CSS und JavaScript, ohne Build-Schritt.

## Funktionen

- Karte, Satellit und Topo; Flugplätze in Europa als Marker, Suche nach Name, ICAO-Kennung oder Koordinaten
- Route per Touch oder Maus: Punkte setzen, verschieben, löschen, dazwischen einfügen, zurück zum Start
- Flugzeit mit Trimmer langsam und schnell, Gegen- und Rückenwind je Abschnitt
- Höhenprofil: Gelände und Flughöhe entlang der Route
- Beim ersten Start ein Hinweis zur Eigenverantwortung, der bestätigt werden muss
- Umschalter „Nullwind“: Route ohne Wetterdaten und Datum berechnen
- Abflugtag und -zeit, Höhenvergleich mit kürzester Flugzeit und ruhigster Luft
- Benzinbedarf mit Reserve, Warnung bei zu wenig Sprit oder wenn das Gelände die Flughöhe erreicht; einstellbare Grenzen für Bodenwind, Böen, Höhenwind, Scherung und Thermik
- Export als XCTrack (`.xctsk`), GPX, KML und CUP
- Motorschirme, Favoriten und Routen werden nur auf dem Gerät gespeichert
- Infoseite zu Bedienung, Annahmen, Grenzen und Datenquellen (im `<template id="info-page">` in `index.html`, bei Änderungen an der Rechnung mitpflegen)

## Lokal starten

    python3 -m http.server 8000

Dann `http://localhost:8000` öffnen. Tests: `node --test test/*.test.js`

## Flugplatzliste neu erzeugen

`airports.csv` von [OurAirports](https://github.com/davidmegginson/ourairports-data) und die Dateien `{land}_apt.geojson` von
[openAIP](https://www.openaip.net/) (`https://s3.openaip.net/openaip-system-exports/`) laden, dann
`python3 tools/build-airfields.py airports.csv openaip-ordner`. openAIP ist die Grundlage, OurAirports ergänzt fehlende Plätze.

Vor jeder Veröffentlichung die Version erhöhen: `VERSION` in `js/app.js` und `NAME` in `sw.js` (ein Test prüft, dass beide passen).

## Noch offen

- Android-Hülle (WebView) mit direktem Teilen an XCTrack
- Lufträume, Hindernisse (Masten, Windkraftanlagen)
- Flugplätze deutlicher hervorheben
- Weitere Sprachen und Einheiten

## Daten

Gelände: [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (Mapzen, AWS; Quellen auf der Infoseite). Wind: [Open-Meteo](https://open-meteo.com/) (CC BY 4.0, frei nur für nicht-kommerzielle Nutzung), Wind wahlweise von DWD ICON, ECMWF IFS, Météo-France, NOAA GFS oder UK Met Office; Thermik von NOAA GFS.
Flugplätze: openAIP (CC BY-NC 4.0) und OurAirports (gemeinfrei), siehe [data/LICENSE.md](data/LICENSE.md). Karten: OpenStreetMap, OpenTopoMap, Esri World Imagery. Kartenbibliothek: Leaflet (BSD-2, siehe `vendor/leaflet/LICENSE`).

**Nur eine Planungshilfe, alle Angaben ohne Gewähr.**
