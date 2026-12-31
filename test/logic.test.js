const test = require('node:test');
const assert = require('node:assert');
const L = require('../js/logic.js');

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} ≠ ${b}`);
const start = { lat: 48.5, lon: 9.4 };
const north = { lat: 48.6, lon: 9.4 };

test('Angezeigte Version passt zum Zwischenspeicher', () => {
  const fs = require('node:fs'), path = require('node:path');
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.equal(read('js/app.js').match(/VERSION = '([^']+)'/)[1], read('sw.js').match(/NAME = 'ppg-([^']+)'/)[1]);
});

test('Entfernung, Kurs und geschlossene Route', () => {
  near(L.distance(start, north), 11119, 20);
  near(L.bearing(start, north), 0, 0.01);
  near(L.totalDistance(L.routePoints(start, [north], true)), 22238, 40);
  assert.equal(L.routePoints(start, [], true).length, 1);
  assert.equal(L.routePoints(null, [north], false).length, 0);
});

test('Wind: Rücken-, Gegen- und Seitenwind', () => {
  assert.equal(L.groundSpeed(40, 0, { speed: 10, dir: 180 }).toFixed(2), '50.00');
  assert.equal(L.groundSpeed(40, 0, { speed: 10, dir: 0 }).toFixed(2), '30.00');
  near(L.groundSpeed(40, 0, { speed: 24, dir: 270 }), 32, 0.001);
  assert.equal(L.groundSpeed(40, 0, { speed: 40, dir: 0 }), null);
  assert.equal(L.groundSpeed(40, 0, { speed: 45, dir: 90 }), null);
});

test('Rücken- und Gegenwind je Abschnitt', () => {
  near(L.tailwind(0, { speed: 10, dir: 180 }), 10, 1e-9);
  near(L.tailwind(180, { speed: 10, dir: 180 }), -10, 1e-9);
  near(L.tailwind(90, { speed: 10, dir: 180 }), 0, 1e-9);
  const f = L.flight(L.routePoints(start, [north], true), 40, { speed: 10, dir: 180 });
  assert.deepEqual(f.parts.map(p => Math.round(p.gs)), [50, 30]);
});

test('Hin und zurück dauert mit Wind länger als ohne', () => {
  const pts = L.routePoints(start, [north], true);
  const calm = L.flight(pts, 40, null).hours, windy = L.flight(pts, 40, { speed: 15, dir: 0 }).hours;
  near(calm, 22.238 / 40, 0.002);
  assert.ok(windy > calm);
});

test('Sprit mit Reserve', () => {
  const f = L.fuel(1, 4.5, 11.5, 30);
  near(f.used, 4.5, 1e-9); near(f.need, 6.75, 1e-9); near(f.left, 7, 1e-9);
  assert.equal(f.state, 'ok');
  assert.equal(L.fuel(2.2, 4.5, 11.5, 30).state, 'reserve');
  assert.equal(L.fuel(3, 4.5, 11.5, 30).state, 'empty');
  assert.equal(L.fuel(null, 4.5, 11.5, 30), null);
});

const t0 = Date.UTC(2027, 0, 1, 12) / 1000;
const forecast = {
  elevation: 700,
  hourly: {
    time: [t0, t0 + 3600],
    wind_speed_10m: [5, 15], wind_direction_10m: [270, 270], wind_gusts_10m: [9, 19],
    wind_speed_80m: [10, 10], wind_direction_80m: [270, 270],
    wind_speed_850hPa: [30, 30], wind_direction_850hPa: [270, 270], geopotential_height_850hPa: [1500, 1500],
    wind_speed_1000hPa: [3, 3], wind_direction_1000hPa: [90, 90], geopotential_height_1000hPa: [110, 110]
  }
};

test('Windprofil interpoliert über Zeit und Höhe, Stufen unter Grund entfallen', () => {
  const p = L.profileAt(forecast, (t0 + 1800) * 1000);
  near(L.windAt(p, 710).speed, 10, 1e-6, 'Zeitmittel am Boden');
  near(L.windAt(p, 1140).speed, 20, 1e-6, 'Mitte zwischen 780 m und 1500 m');
  near(L.windAt(p, 100).speed, 10, 1e-6, 'unterhalb gilt die unterste Stufe');
  near(L.windAt(p, 3000).speed, 30, 1e-6);
  near(L.windAt(p, 1140).dir, 270, 1e-6);
  assert.equal(L.profileAt(forecast, (t0 - 60) * 1000), null);
  assert.equal(L.profileAt(forecast, (t0 + 3700) * 1000), null);
});

test('Fehlende Höhenstufen und Ende der Vorhersage', () => {
  const fc = { elevation: 100, hourly: {
    time: [t0, t0 + 3600, t0 + 7200],
    wind_speed_10m: [10, 10, null], wind_direction_10m: [270, 270, null],
    wind_speed_850hPa: [30, 30, null], wind_direction_850hPa: [270, 270, null], geopotential_height_850hPa: [1500, 1500, null]
  } };
  near(L.windAt(L.profileAt(fc, t0 * 1000), 805).speed, 20, 0.1);
  assert.equal(L.profileAt(fc, (t0 + 7200) * 1000), null);
});

test('Höhenvergleich: schnellste und ruhigste Höhe', () => {
  // unten Gegenwind, oben Windstille: oben ist schneller
  const prof = { ground: 0, gust: null, surface: null, levels: [{ z: 0, ...L.toVec(20, 0) }, { z: 600, ...L.toVec(0, 0) }, { z: 2000, ...L.toVec(0, 0) }] };
  const pts = L.routePoints(start, [north], false);
  const r = L.compareHeights({ pts, profile: prof, startElev: 0, airspeed: 40, thermal: null });
  assert.equal(r.rows.length, 19);
  assert.ok(r.fastest.agl >= 550 && r.fastest.agl <= 600, String(r.fastest.agl));
  assert.ok(r.calmest.agl >= 700);
  // Thermik bis 500 m macht die Luft darunter unruhig
  const calm = { ground: 0, gust: null, surface: null, levels: [{ z: 0, u: 0, v: 0 }, { z: 2000, u: 0, v: 0 }] };
  assert.equal(L.compareHeights({ pts, profile: calm, startElev: 0, airspeed: 40, thermal: { blh: 500, top: 500, w: 2 } }).calmest.agl, 500);
});

test('Thermik nur bei Wärmefluss nach oben', () => {
  assert.equal(L.thermalStrength(-50, 0, 800, 10), 0);
  near(L.thermalStrength(200, 100, 1500, 20), 2.05, 0.15);
});

test('Suche nach Kennung, Name, Ort und Koordinaten', () => {
  const fields = [['EDSG', 'Grabenstetten Airfield', 48.5, 9.4, 'G', 710, 'DE', 'Grabenstetten'], ['LOWW', 'Vienna', 48.1, 16.5, 'L', 180, 'AT', 'Wien'], ['EDTY', 'Schwäbisch Hall', 49.1, 9.8, 'S', 400, 'DE', 'Schwäbisch Hall']];
  assert.equal(L.searchFields(fields, 'edsg')[0][0], 'EDSG');
  assert.equal(L.searchFields(fields, 'schwaebisch')[0][0], 'EDTY');
  assert.equal(L.searchFields(fields, 'Wien')[0][0], 'LOWW');
  assert.equal(L.searchFields(fields, 'e').length, 0);
  assert.deepEqual(L.parseCoords('48.53611, 9.43694'), { lat: 48.53611, lon: 9.43694 });
  assert.equal(L.parseCoords('EDSG'), null);
  assert.deepEqual(L.parseCoords('48,536 9,437'), { lat: 48.536, lon: 9.437 });
  assert.deepEqual(L.parseCoords('48,536, 9,437'), { lat: 48.536, lon: 9.437 });
  assert.equal(L.parseCoords('48,53'), null);
  // Flugplätze vor Heliports, deutsche Städtenamen
  const city = [['EDXH', 'München Klinik Heliport', 48.1, 11.5, 'H', 500, 'DE', 'München'], ['EDDM', 'Munich Airport', 48.35, 11.8, 'L', 450, 'DE', 'Munich']];
  assert.equal(L.searchFields(city, 'München')[0][0], 'EDDM');
  assert.equal(L.searchFields(city, 'Münch')[0][0], 'EDDM');
});

test('Export: XCTrack, GPX, KML, CUP', () => {
  const wps = L.named(L.routePoints({ ...start, name: 'EDSG' }, [north, { lat: 48.55, lon: 9.5 }], true), true);
  assert.deepEqual(wps.map(w => w.name), ['EDSG', 'P01', 'P02', 'EDSG']);
  const task = JSON.parse(L.toXctsk(wps));
  assert.equal(task.taskType, 'CLASSIC');
  assert.equal(task.version, 1);
  assert.deepEqual(task.turnpoints[1], { radius: 100, waypoint: { name: 'P01', lat: 48.6, lon: 9.4, altSmoothed: 0 } });
  assert.ok(L.toGpx(wps, 'A & B').includes('<name>A &amp; B</name>'));
  assert.equal(L.toGpx(wps, 'x').match(/<rtept /g).length, 4);
  assert.ok(L.toKml(wps, 'x').includes('9.4,48.5,0 9.4,48.6,0'));
  const cup = L.toCup(wps, 'Runde');
  assert.ok(cup.includes('4830.000N,00924.000E'));
  assert.equal(cup.split('-----Related Tasks-----')[0].trim().split('\r\n').length, 4); // Kopf + 3 Punkte
  assert.equal(L.cupAngle(-0.9999999, 2, 'N', 'S'), '0100.000S');
});

test('Geländeprofil: höchstens so viele Punkte wie erlaubt', () => {
  const pts = L.routePoints(start, [{ lat: 49.5, lon: 9.4 }], true);
  const s = L.samplePath(pts, 100);
  assert.equal(s.length, 100);
  near(s[0].lat, 48.5, 1e-9); near(s[99].lat, 48.5, 1e-6); near(s[99].at, L.totalDistance(pts), 0.1);
});

test('Vorschläge nur über der Geländegrenze und mit sicherem Wind', () => {
  const calm = { ground: 600, gust: null, surface: null, levels: [{ z: 610, u: 0, v: 0 }, { z: 3000, u: 0, v: 0 }] };
  const pts = L.routePoints(start, [north], false);
  const r = L.compareHeights({ pts, profile: calm, startElev: 360, airspeed: 40, thermal: null, floor: 900 });
  assert.equal(r.fastest.amsl, 910);
  assert.ok(r.calmest.amsl >= 900);
  assert.ok(r.rows[0].low && r.rows[0].unsure);
  const none = L.compareHeights({ pts, profile: calm, startElev: 360, airspeed: 40, thermal: null, floor: 2000 });
  assert.equal(none.fastest, null);
  assert.equal(none.calmest, null);
});

test('Thermik begrenzt das Urteil nach unten', () => {
  assert.equal(L.calmLevel(9.6, { w: 1.5, top: 800 }, 300), 1);
  assert.equal(L.calmLevel(9.6, { w: 1.2, top: 800 }, 300), 0);
  assert.equal(L.calmLevel(9.6, { w: 1.2, top: 800 }, 300, [1, 2]), 1);
  assert.equal(L.calmLevel(5, { w: 2.1, top: 800 }, 300), 2);
  assert.equal(L.calmLevel(5, { w: 2.1, top: 800 }, 900), 0);
});

test('Böen: höherer der beiden Stundenwerte', () => {
  assert.equal(L.profileAt(forecast, (t0 + 600) * 1000).gust, 19);
  assert.equal(L.surfaceAt(forecast, (t0 + 600) * 1000).gust, 19);
});

test('Sonnenauf- und -untergang in Stuttgart', () => {
  const utc = ms => new Date(ms).getUTCHours() * 60 + new Date(ms).getUTCMinutes();
  const w = L.sunTimes(Date.UTC(2026, 11, 30, 11), 48.78, 9.18);
  near(utc(w.rise), 7 * 60 + 17, 4); near(utc(w.set), 15 * 60 + 37, 4);
  assert.ok(w.dawn < w.rise && w.dusk > w.set);
  const s = L.sunTimes(Date.UTC(2027, 5, 21, 11), 48.78, 9.18);
  near(utc(s.rise), 3 * 60 + 20, 4); near(utc(s.set), 19 * 60 + 31, 4);
});

test('Höhenkacheln: Lage und Farbwerte', () => {
  assert.deepEqual([L.tilePixel(48.53611, 9.43694, 11).x, L.tilePixel(48.53611, 9.43694, 11).y], [1077, 707]);
  assert.equal(L.terrarium(130, 188, 0), 700);
});

test('Fehlermeldung nennt den Grund', () => {
  assert.match(L.loadError({ status: 429, reason: 'Hourly API request limit exceeded.' }, true), /Abruflimit von Open-Meteo pro Stunde/);
  assert.equal(L.loadError(new TypeError('Failed to fetch'), false), 'Kein Netz.');
  assert.match(L.loadError({ status: 503 }, true), /HTTP 503/);
  assert.match(L.loadError(new TypeError('Failed to fetch'), true), /nicht erreichbar/);
});

test('Höhenprofil verdichten behält Anfang, Ende und höchsten Punkt', () => {
  const s = Array.from({ length: 1000 }, (_, i) => ({ at: i * 50, elev: i === 537 ? 900 : 400 }));
  const p = L.peaks(s, 300);
  assert.ok(p.length <= 300);
  assert.equal(p[0].at, 0); assert.equal(p[p.length - 1].at, 999 * 50);
  assert.equal(Math.max(...p.map(x => x.elev)), 900);
  assert.equal(L.peaks(s.slice(0, 10), 300).length, 10);
});

test('Thermik zählt über Meer, Meerestiefen als Meereshöhe', () => {
  const fc = { elevation: 750, hourly: { time: [t0], boundary_layer_height: [600], sensible_heat_flux: [200], latent_heat_flux: [0], temperature_2m: [15] } };
  const th = L.thermalAt(fc, t0 * 1000);
  assert.equal(th.top, 1350);
  assert.equal(L.calmLevel(5, th, 964) > 0, true);
  assert.equal(L.surfaceHeight(-18), 0);
  assert.equal(L.surfaceHeight(-4), -4);
});

test('Warngrenzen: Stufen, stärkster Höhenwind und Scherwind', () => {
  assert.deepEqual([12, 13, 15, 16].map(v => L.windLevel(v, L.LIMITS.ground)), [0, 1, 1, 2]);
  assert.deepEqual([1.3, 1.4, 2].map(w => L.thermLevel(w, L.LIMITS.therm)), [0, 1, 2]);
  const prof = (z150, dir = 0) => ({ ground: 100, surface: L.toVec(10, 0), levels: [{ z: 110, ...L.toVec(10, 0) }, { z: 250, ...L.toVec(z150, dir) }, { z: 2000, ...L.toVec(5, dir) }] });
  near(L.maxWind(prof(30), 100, 900).speed, 30, 1.5);
  assert.equal(L.shear(prof(12)), null);
  assert.equal(L.shear(prof(28)).z <= 150, true);
  assert.equal(Math.round(L.shear(prof(12, 90)).to), 90);
});

test('Reichweite: ohne Wind, mit Wind, Wind stärker als das Tempo', () => {
  const T = 11.5 / 4 - 0.5, wind = { speed: 20, dir: 270 }, near = (a, b) => assert.ok(Math.abs(a - b) < 0.1, `${a} statt ${b}`);
  near(L.range(40, null, T, false).max, 95);
  near(L.range(40, null, T, true).max, 47.5);
  const one = L.range(40, wind, T, false);
  near(one.max, 142.5); near(one.min, 47.5);
  near(one.points[18][0], 142.5); // Richtung Osten = mit dem Wind
  near(-one.points[54][0], 47.5);
  const back = L.range(40, wind, T, true);
  near(back.min, 35.6); near(back.max, 41.1);
  near(back.points[18][0], 35.6); near(back.points[0][1], 41.1);
  const strong = L.range(40, { speed: 45, dir: 270 }, T, true);
  assert.equal(strong.max, 0); assert.equal(strong.around, false);
  const away = L.range(40, { speed: 45, dir: 270 }, T, false);
  assert.equal(away.around, false); near(away.max, T * 85);
  assert.equal(L.range(40, wind, 0, true), null);
});

test('„Was ist neu?“ wird mit jeder Version nachgeführt', () => {
  const fs = require('node:fs'), path = require('node:path');
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.equal(read('index.html').match(/id="info-new" data-version="([^"]+)"/)[1], read('js/app.js').match(/VERSION = '([^']+)'/)[1]);
});

test('Route als Link: hin und zurück bleibt sie gleich, Fremdes wird abgewiesen oder bereinigt', () => {
  const route = { start: { lat: 48.5411, lon: 9.4278, name: 'Grabenstetten „Süd“ 🪂' }, points: [{ lat: 48.57, lon: 8.81 }], closed: true };
  const back = L.decodeShare(L.encodeShare(route, 300, Date.UTC(2027, 0, 2, 13)));
  assert.deepEqual(back, { route, height: 300, departure: Date.UTC(2027, 0, 2, 13) });
  const code = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  for (const bad of ['', 'abc', '%%%', code(null), code({ v: 2, p: [[1, 2]] }), code({ v: 1, p: [] }), code({ v: 1, p: [['48', 9]] }), code({ v: 1, p: [[91, 9]] }), code({ v: 1, p: Array(201).fill([1, 2]) })]) assert.equal(L.decodeShare(bad), null, bad);
  const odd = L.decodeShare(code({ v: 1, p: [[1, 2, 'a\u202e\n<b>' + 'x'.repeat(99)]], c: 1, h: 5000, t: 'x', extra: 1 }));
  assert.equal(odd.route.start.name, 'a<b>' + 'x'.repeat(56));
  assert.deepEqual([odd.route.closed, odd.height, odd.departure], [false, null, null]);
});

test('„Ruhigste Luft“: kein Vorschlag bei starkem Wind, auch ohne Wegpunkte', () => {
  const profile = speed => ({ levels: [{ z: 10, u: speed, v: 0 }, { z: 3000, u: speed, v: 0 }], gust: null, surface: null });
  const opts = { pts: [start], startElev: 0, airspeed: 40, thermal: { blh: 100, top: 100, w: 0 } };
  const strong = L.compareHeights({ ...opts, profile: profile(74) });
  assert.deepEqual([strong.calmest, strong.noCalm], [null, 'wind']);
  const light = L.compareHeights({ ...opts, profile: profile(8) });
  assert.ok(light.calmest && light.noCalm === null);
});

test('Reichweite „nur hin“: die Linie umschließt genau alles, was in der Flugzeit erreichbar ist', () => {
  const V = 40, T = 1.5;
  const inside = (p, poly) => poly.reduce((odd, a, i) => {
    const b = poly[(i + 1) % poly.length];
    return (a[1] > p[1]) !== (b[1] > p[1]) && p[0] < a[0] + (p[1] - a[1]) / (b[1] - a[1]) * (b[0] - a[0]) ? !odd : odd;
  }, false);
  // kleinster Überschuss an Eigenweg, um den Punkt bis zur Zeit T zu erreichen (≤ 0: erreichbar)
  const miss = (p, w) => Math.min(...Array.from({ length: 2001 }, (_, i) => i / 2000 * T).map(t => Math.hypot(p[0] - w.u * t, p[1] - w.v * t) - V * t));
  for (const speed of [0, 20, 38, 40, 42, 58, 120]) {
    for (const dir of [270, 33, 180]) {
      const wind = { speed, dir }, w = L.toVec(speed, dir);
      const r = L.range(V, wind, T, false);
      for (const p of r.points) assert.ok(miss(p, w) < 0.1, `Rand nicht erreichbar bei ${speed}/${dir}: ${p}`);
      // Stichproben: zu verschiedenen Zeiten in alle Richtungen geflogen, muss innerhalb liegen
      for (let t = 0.1; t <= T; t += 0.2) {
        for (let b = 0; b < 6.28; b += 0.3) {
          const p = [w.u * t + 0.97 * V * t * Math.cos(b), w.v * t + 0.97 * V * t * Math.sin(b)];
          assert.ok(inside(p, r.points), `erreichbar, aber außerhalb bei ${speed}/${dir}, t=${t}`);
        }
      }
      near(Math.max(...r.points.map(p => Math.hypot(...p))), r.max, 0.3);
    }
  }
});
