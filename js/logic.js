// Reine Rechenlogik ohne DOM und Netz. Läuft im Browser und in den Tests (Node).
(function (root) {
  'use strict';

  const RAD = Math.PI / 180;
  const R = 6371000; // mittlerer Erdradius in Metern

  // ---------- Geometrie ----------
  function distance(a, b) { // Meter
    const dLat = (b.lat - a.lat) * RAD, dLon = (b.lon - a.lon) * RAD;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function bearing(a, b) { // Kurs in Grad, 0 = Nord
    const dLon = (b.lon - a.lon) * RAD;
    const y = Math.sin(dLon) * Math.cos(b.lat * RAD);
    const x = Math.cos(a.lat * RAD) * Math.sin(b.lat * RAD) - Math.sin(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.cos(dLon);
    return (Math.atan2(y, x) / RAD + 360) % 360;
  }

  // Start, Wegpunkte und bei geschlossener Route wieder der Start
  function routePoints(start, points, closed) {
    if (!start) return [];
    const list = [start, ...points];
    if (closed && points.length) list.push(start);
    return list;
  }

  function legs(pts) {
    const out = [];
    for (let i = 1; i < pts.length; i++) {
      out.push({ from: pts[i - 1], to: pts[i], dist: distance(pts[i - 1], pts[i]), course: bearing(pts[i - 1], pts[i]) });
    }
    return out;
  }

  const totalDistance = pts => legs(pts).reduce((s, l) => s + l.dist, 0);

  // Punkte in gleichmäßigem Abstand entlang der Route (für das Geländeprofil)
  function samplePath(pts, max) {
    const ls = legs(pts), total = ls.reduce((s, l) => s + l.dist, 0);
    if (!pts.length) return [];
    if (!total) return [{ lat: pts[0].lat, lon: pts[0].lon, at: 0 }];
    const n = Math.min(max, Math.max(2, Math.ceil(total / 150) + 1));
    const out = [];
    let leg = 0, before = 0;
    for (let k = 0; k < n; k++) {
      const at = total * k / (n - 1);
      while (leg < ls.length - 1 && before + ls[leg].dist < at) before += ls[leg++].dist;
      const l = ls[leg], f = l.dist ? Math.min(1, (at - before) / l.dist) : 0;
      out.push({ lat: l.from.lat + (l.to.lat - l.from.lat) * f, lon: l.from.lon + (l.to.lon - l.from.lon) * f, at });
    }
    return out;
  }

  // Mittelpunkt des Routengebiets: dort wird der Wind abgefragt
  function center(pts) {
    const lats = pts.map(p => p.lat), lons = pts.map(p => p.lon);
    return { lat: (Math.min(...lats) + Math.max(...lats)) / 2, lon: (Math.min(...lons) + Math.max(...lons)) / 2 };
  }

  // ---------- Wind ----------
  // Geschwindigkeit in km/h, Richtung = woher der Wind kommt
  const toVec = (speed, dir) => ({ u: -speed * Math.sin(dir * RAD), v: -speed * Math.cos(dir * RAD) });
  const fromVec = w => ({ speed: Math.hypot(w.u, w.v), dir: (Math.atan2(-w.u, -w.v) / RAD + 360) % 360 });
  const mix = (a, b, f) => ({ u: a.u + (b.u - a.u) * f, v: a.v + (b.v - a.v) * f });

  const NEAR = [10, 80, 120, 180]; // Höhen über Modellgrund
  const PRESSURE = [1000, 975, 950, 925, 900, 850, 800, 700];

  // Windprofil zur Zeit t (ms, UTC) aus der Open-Meteo-Antwort, Höhen über Meer
  function profileAt(fc, t) {
    const h = fc.hourly, times = h.time;
    const sec = t / 1000;
    if (!times || !times.length || sec < times[0] || sec > times[times.length - 1]) return null;
    let i = 0;
    while (i < times.length - 2 && times[i + 1] <= sec) i++;
    const f = times.length > 1 ? Math.min(1, Math.max(0, (sec - times[i]) / (times[i + 1] - times[i]))) : 0;
    const val = key => {
      const a = h[key] && h[key][i], b = h[key] && h[key][i + 1];
      if (f >= 1) return b == null ? null : b;
      if (a == null) return f > 0.5 && b != null ? b : null;
      return b == null ? a : a + (b - a) * f;
    };
    const vec = (sk, dk) => {
      const at = j => (h[sk] && h[dk] && h[sk][j] != null && h[dk][j] != null) ? toVec(h[sk][j], h[dk][j]) : null;
      const a = at(i), b = at(i + 1);
      if (f >= 1) return b;
      return a && b ? mix(a, b, f) : (a || b);
    };
    const ground = fc.elevation || 0;
    const levels = [];
    for (const z of NEAR) {
      const w = vec(`wind_speed_${z}m`, `wind_direction_${z}m`);
      if (w) levels.push({ z: ground + z, ...w });
    }
    const top = levels.length ? levels[levels.length - 1].z : ground;
    const upper = [];
    for (const p of PRESSURE) {
      const z = val(`geopotential_height_${p}hPa`), w = vec(`wind_speed_${p}hPa`, `wind_direction_${p}hPa`);
      if (z != null && w && z > top + 20) upper.push({ z, ...w });
    }
    upper.sort((a, b) => a.z - b.z);
    levels.push(...upper);
    if (!levels.length) return null;
    return { levels, ground, gust: val('wind_gusts_10m'), surface: vec('wind_speed_10m', 'wind_direction_10m') };
  }

  // Wind in einer Höhe über Meer; außerhalb des Profils gilt die nächste Stufe
  function windAt(profile, z) {
    const l = profile.levels;
    if (z <= l[0].z) return fromVec(l[0]);
    for (let i = 1; i < l.length; i++) {
      if (z <= l[i].z) return fromVec(mix(l[i - 1], l[i], (z - l[i - 1].z) / (l[i].z - l[i - 1].z)));
    }
    return fromVec(l[l.length - 1]);
  }

  // ---------- Flugzeit ----------
  // Geschwindigkeit über Grund bei gehaltenem Kurs; null = Strecke so nicht fliegbar
  function groundSpeed(airspeed, course, wind) {
    if (!wind || !wind.speed) return airspeed;
    const w = toVec(wind.speed, wind.dir);
    const along = w.u * Math.sin(course * RAD) + w.v * Math.cos(course * RAD);
    const cross = w.u * Math.cos(course * RAD) - w.v * Math.sin(course * RAD);
    if (Math.abs(cross) >= airspeed) return null;
    const gs = Math.sqrt(airspeed * airspeed - cross * cross) + along;
    return gs > 3 ? gs : null;
  }

  // Windanteil längs zum Kurs in km/h: positiv = Rückenwind, negativ = Gegenwind
  const tailwind = (course, wind) => wind ? -wind.speed * Math.cos((wind.dir - course) * RAD) : 0;

  // Flugzeit in Stunden; Teilstrecken mit Kurs, Länge und Geschwindigkeit über Grund
  function flight(pts, airspeed, wind) {
    let hours = 0, possible = true;
    const parts = legs(pts).map(l => {
      const gs = l.dist < 1 ? airspeed : groundSpeed(airspeed, l.course, wind);
      if (gs == null) possible = false; else hours += l.dist / 1000 / gs;
      return { ...l, gs };
    });
    return { hours: possible && airspeed > 0 ? hours : null, parts };
  }

  // ---------- Sprit ----------
  function fuel(hours, perHour, tank, reserveMin) {
    if (hours == null || !(perHour > 0)) return null;
    const used = hours * perHour, reserve = reserveMin / 60 * perHour;
    const out = { used, reserve, need: used + reserve };
    if (tank > 0) {
      out.tank = tank;
      out.left = tank - used;
      out.endurance = tank / perHour;
      out.state = used > tank ? 'empty' : out.need > tank ? 'reserve' : 'ok';
    }
    return out;
  }

  // ---------- Ruhige Luft und optimale Höhe ----------
  // Stärke der Thermik als Steiggeschwindigkeit in m/s (konvektive Geschwindigkeitsskala w*)
  function thermalStrength(sensible, latent, blh, tempC) {
    if (sensible == null || !blh) return 0;
    const flux = sensible + 0.07 * Math.max(0, latent || 0); // W/m²
    if (flux <= 0) return 0;
    return Math.cbrt(9.81 / (273.15 + (tempC == null ? 15 : tempC)) * (flux / 1200) * blh);
  }

  // Werte für die Thermik zur Zeit t
  function thermalAt(fc, t) {
    if (!fc || !fc.hourly) return null;
    const h = fc.hourly, sec = t / 1000;
    let best = -1;
    h.time.forEach((x, i) => { if (best < 0 || Math.abs(x - sec) < Math.abs(h.time[best] - sec)) best = i; });
    if (best < 0 || Math.abs(h.time[best] - sec) > 2 * 3600) return null;
    const v = k => h[k] && h[k][best];
    const blh = v('boundary_layer_height');
    if (blh == null) return null;
    return { blh, w: thermalStrength(v('sensible_heat_flux'), v('latent_heat_flux'), blh, v('temperature_2m')) };
  }

  // Unruhe in einer Höhe: kleiner ist ruhiger. Faustformel aus Windstärke, Scherung, Böen und Thermik.
  function roughness(profile, startElev, agl, thermal) {
    const z = startElev + agl;
    const here = windAt(profile, z);
    const lo = windAt(profile, z - 100), hi = windAt(profile, z + 100);
    const a = toVec(lo.speed, lo.dir), b = toVec(hi.speed, hi.dir);
    const shear = Math.hypot(b.u - a.u, b.v - a.v); // km/h je 200 m
    let gust = 0;
    if (profile.gust != null && profile.surface) {
      const spread = Math.max(0, profile.gust - fromVec(profile.surface).speed);
      gust = spread * Math.max(0, 1 - agl / 600); // Bodenböen wirken nach oben immer weniger
    }
    let therm = 0;
    if (thermal && thermal.w > 0 && agl < thermal.blh) therm = 8 * thermal.w;
    return { score: 0.4 * here.speed + 1.5 * shear + 0.6 * gust + therm, shear, gust, therm, wind: here };
  }

  const calmClass = score => score < 10 ? 0 : score < 20 ? 1 : 2; // ruhig, mäßig, unruhig

  // Alle Höhen durchrechnen und die schnellste und die ruhigste wählen
  function compareHeights(opts) {
    const { pts, profile, startElev, airspeed, thermal, min = 100, max = 1000, step = 50 } = opts;
    const rows = [];
    for (let agl = min; agl <= max; agl += step) {
      const r = roughness(profile, startElev, agl, thermal);
      rows.push({ agl, amsl: startElev + agl, wind: r.wind, hours: pts.length > 1 ? flight(pts, airspeed, r.wind).hours : null, rough: r.score });
    }
    const flyable = rows.filter(r => r.hours != null);
    const fastest = flyable.length ? flyable.reduce((a, b) => b.hours < a.hours - 1 / 120 ? b : a) : null; // unter 30 s Gewinn bleibt man tiefer
    // Als ruhigste Höhe nur ab 150 m über Start, und nur wenn die Strecke dort fliegbar ist
    const calmPool = rows.filter(r => r.agl >= 150 && (pts.length < 2 || r.hours != null));
    const calmest = calmPool.length ? calmPool.reduce((a, b) => b.rough < a.rough - 0.5 ? b : a) : null;
    return { rows, fastest, calmest };
  }

  // ---------- Suche ----------
  const fold = s => String(s || '').toLowerCase().replace(/ß/g, 'ss').replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  // Eingaben wie "48.53611, 9.43694"
  function parseCoords(text) {
    const m = String(text).trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*[,; ]\s*(-?\d{1,3}(?:\.\d+)?)$/);
    if (!m) return null;
    const lat = Number(m[1]), lon = Number(m[2]);
    return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
  }

  // Plätze im Format [Kennung, Name, lat, lon, Typ, Höhe, Land, Ort]
  function searchFields(fields, query, limit = 8) {
    const q = fold(query).trim();
    if (q.length < 2) return [];
    const hits = [];
    for (const f of fields) {
      const code = fold(f[0]), name = fold(f[1]), town = fold(f[7]);
      let rank = null;
      if (code === q) rank = 0;
      else if (code.startsWith(q)) rank = 1;
      else if (town.startsWith(q) || name.startsWith(q)) rank = 2;
      else if (name.includes(q) || town.includes(q)) rank = 3;
      if (rank != null) hits.push([rank, f[6] === 'DE' ? 0 : 1, f]);
    }
    return hits.sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, limit).map(h => h[2]);
  }

  // ---------- Export ----------
  const xml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

  // Wegpunkte mit Namen: Start, P01, P02 …, am Ende bei geschlossener Route wieder der Start
  function named(pts, closed) {
    return pts.map((p, i) => {
      const back = closed && i === pts.length - 1 && i > 0;
      return { lat: +p.lat.toFixed(6), lon: +p.lon.toFixed(6), name: i === 0 || back ? (pts[0].name || 'Start') : (p.name || 'P' + String(i).padStart(2, '0')) };
    });
  }

  // XCTrack-Aufgabe, Version 1
  function toXctsk(wps) {
    return JSON.stringify({
      version: 1,
      taskType: 'CLASSIC',
      turnpoints: wps.map(p => ({ radius: 100, waypoint: { name: p.name, lat: p.lat, lon: p.lon, altSmoothed: 0 } }))
    }, null, 1);
  }

  function toGpx(wps, title) {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="PPG Flight Planner" xmlns="http://www.topografix.com/GPX/1/1">\n'
      + wps.map(p => `  <wpt lat="${p.lat}" lon="${p.lon}"><name>${xml(p.name)}</name></wpt>`).join('\n')
      + `\n  <rte><name>${xml(title)}</name>\n`
      + wps.map(p => `    <rtept lat="${p.lat}" lon="${p.lon}"><name>${xml(p.name)}</name></rtept>`).join('\n')
      + '\n  </rte>\n</gpx>\n';
  }

  function toKml(wps, title) {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document>\n'
      + `  <name>${xml(title)}</name>\n`
      + wps.map(p => `  <Placemark><name>${xml(p.name)}</name><Point><coordinates>${p.lon},${p.lat},0</coordinates></Point></Placemark>`).join('\n')
      + `\n  <Placemark><name>${xml(title)}</name><LineString><tessellate>1</tessellate><coordinates>`
      + wps.map(p => `${p.lon},${p.lat},0`).join(' ')
      + '</coordinates></LineString></Placemark>\n</Document></kml>\n';
  }

  // SeeYou CUP: Breite als GGMM.mmm, Länge als GGGMM.mmm
  function cupAngle(value, width, pos, neg) {
    let deg = Math.floor(Math.abs(value)), min = (Math.abs(value) - deg) * 60;
    if (+min.toFixed(3) >= 60) { deg++; min = 0; }
    return String(deg).padStart(width, '0') + min.toFixed(3).padStart(6, '0') + (value < 0 ? neg : pos);
  }

  function toCup(wps, title) {
    const q = s => '"' + String(s).replace(/"/g, '""').replace(/[\r\n]+/g, ' ') + '"';
    const unique = [], names = [];
    for (const p of wps) {
      let k = unique.findIndex(u => u.lat === p.lat && u.lon === p.lon);
      if (k < 0) k = unique.push(p) - 1;
      names.push(unique[k].name);
    }
    return 'name,code,country,lat,lon,elev,style,rwdir,rwlen,freq,desc\r\n'
      + unique.map(p => [q(p.name), q(p.name), '', cupAngle(p.lat, 2, 'N', 'S'), cupAngle(p.lon, 3, 'E', 'W'), '', 1, '', '', '', ''].join(',')).join('\r\n')
      + '\r\n-----Related Tasks-----\r\n'
      + [q(title), q(names[0]), ...names.map(q), q(names[names.length - 1])].join(',') + '\r\n';
  }

  const api = {
    distance, bearing, routePoints, legs, totalDistance, samplePath, center,
    toVec, fromVec, profileAt, windAt, PRESSURE, NEAR,
    groundSpeed, tailwind, flight, fuel, thermalStrength, thermalAt, roughness, calmClass, compareHeights,
    fold, parseCoords, searchFields, named, toXctsk, toGpx, toKml, toCup, cupAngle
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Logic = api;
})(this);
