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
  function samplePath(pts, max, step = 150) {
    const ls = legs(pts), total = ls.reduce((s, l) => s + l.dist, 0);
    if (!pts.length) return [];
    if (!total) return [{ lat: pts[0].lat, lon: pts[0].lon, at: 0 }];
    const n = Math.min(max, Math.max(2, Math.ceil(total / step) + 1));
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

  // ---------- Gelände ----------
  // Lage eines Punkts in den Höhenkacheln (Web-Mercator, 256 Pixel je Kachel)
  function tilePixel(lat, lon, zoom) {
    const n = 2 ** zoom, s = Math.sin(Math.max(-85, Math.min(85, lat)) * RAD);
    const fx = (((lon + 180) / 360) % 1 + 1) % 1 * n;
    const fy = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
    const x = Math.floor(fx), y = Math.floor(fy);
    return { x, y, px: Math.min(255, Math.floor((fx - x) * 256)), py: Math.min(255, Math.floor((fy - y) * 256)) };
  }
  // Höhe in Metern aus den Farbwerten im Format "terrarium"
  const terrarium = (r, g, b) => r * 256 + g + b / 256 - 32768;
  // Die Kacheln enthalten auch Meerestiefen; geflogen wird über dem Wasser
  const surfaceHeight = h => h < -10 ? 0 : h;

  // Warum die Abfrage gescheitert ist, in Worten; online = was der Browser über das Netz weiß
  function loadError(e, online) {
    if (e && e.status === 429) {
      const span = /minutely/i.test(e.reason) ? 'pro Minute' : /hourly/i.test(e.reason) ? 'pro Stunde' : /daily/i.test(e.reason) ? 'pro Tag' : '';
      return `Abruflimit von Open-Meteo${span ? ' ' + span : ''} erreicht. Versuche es später noch einmal.`;
    }
    if (online === false) return 'Kein Netz.';
    if (e && e.status) return `Open-Meteo meldet einen Fehler (HTTP ${e.status}).`;
    if (e && e.name === 'AbortError') return 'Open-Meteo antwortet nicht (Zeitüberschreitung).';
    return 'Open-Meteo ist nicht erreichbar (Verbindung fehlgeschlagen oder blockiert).';
  }

  // Geländeprofil auf höchstens n Stützstellen verdichten; je Abschnitt bleibt der höchste Punkt erhalten
  function peaks(samples, n) {
    if (samples.length <= n) return samples.slice();
    const out = [samples[0]], inner = n - 2, size = (samples.length - 2) / inner;
    for (let i = 0; i < inner; i++) {
      let best = null;
      for (let k = 1 + Math.floor(i * size); k < 1 + Math.floor((i + 1) * size); k++) if (!best || samples[k].elev > best.elev) best = samples[k];
      if (best) out.push(best);
    }
    out.push(samples[samples.length - 1]);
    return out;
  }

  // ---------- Wind ----------
  // Geschwindigkeit in km/h, Richtung = woher der Wind kommt
  const toVec = (speed, dir) => ({ u: -speed * Math.sin(dir * RAD), v: -speed * Math.cos(dir * RAD) });
  const fromVec = w => ({ speed: Math.hypot(w.u, w.v), dir: (Math.atan2(-w.u, -w.v) / RAD + 360) % 360 });
  const mix = (a, b, f) => ({ u: a.u + (b.u - a.u) * f, v: a.v + (b.v - a.v) * f });

  const NEAR = [10, 80, 120, 180]; // Höhen über Modellgrund
  const PRESSURE = [1000, 975, 950, 925, 900, 850, 800, 700];

  // Zugriff auf die Stundenwerte zur Zeit t (ms, UTC); null außerhalb der Vorhersage
  function hourly(fc, t) {
    const h = fc && fc.hourly, times = h && h.time;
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
    // Böen sind der Höchstwert der vorangegangenen Stunde: nicht mitteln, den größeren Wert nehmen
    const gust = () => {
      const v = [f < 1 ? h.wind_gusts_10m && h.wind_gusts_10m[i] : null, h.wind_gusts_10m && h.wind_gusts_10m[i + 1]].filter(x => x != null);
      return v.length ? Math.max(...v) : null;
    };
    return { val, vec, gust };
  }

  // Windprofil zur Zeit t aus der Open-Meteo-Antwort, Höhen über Meer
  function profileAt(fc, t) {
    const at = hourly(fc, t);
    if (!at) return null;
    const { val, vec } = at;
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
    return { levels, ground, gust: at.gust(), surface: vec('wind_speed_10m', 'wind_direction_10m') };
  }

  // Bodenwind und Böen an einem einzelnen Ort
  function surfaceAt(fc, t) {
    const at = hourly(fc, t);
    if (!at) return null;
    const w = at.vec('wind_speed_10m', 'wind_direction_10m'), gust = at.gust();
    return w || gust != null ? { wind: w ? fromVec(w) : null, gust } : null;
  }

  // Liegt die Höhe unter dem Modellboden am Abfragepunkt, gibt es dort keinen passenden Wind
  const windUnsure = (profile, z) => z < profile.ground + 10;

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
    // top = Obergrenze über Meer: die Thermikhöhe zählt über dem Modellboden am Abfragepunkt
    return { blh, top: (fc.elevation || 0) + blh, w: thermalStrength(v('sensible_heat_flux'), v('latent_heat_flux'), blh, v('temperature_2m')) };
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
    if (thermal && thermal.w > 0 && z < thermal.top) therm = 8 * thermal.w;
    return { score: 0.4 * here.speed + 1.5 * shear + 0.6 * gust + therm, shear, gust, therm, wind: here };
  }

  const calmClass = score => score < 10 ? 0 : score < 20 ? 1 : 2; // ruhig, mäßig, unruhig

  // ---------- Warngrenzen ----------
  // Standardwerte wie in der Vorlage "Flugwetter": Wind in km/h [grün bis, gelb bis], Thermik in m/s [gelb ab, rot ab],
  // Scherwind = Zunahme vom Boden bis 150 m und bis 300 m, Drehung in Grad
  const LIMITS = { ground: [12, 15], gust: [17, 20], spread: [8, 10], alt: [20, 25], therm: [1.4, 2], shear150: 15, shear300: 20, turn: 60 };
  // Stufe eines Windwerts: 0 = grün, 1 = gelb, 2 = rot
  const windLevel = (v, [green, yellow]) => v <= green ? 0 : v <= yellow ? 1 : 2;
  const thermLevel = (w, [yellow, red]) => w >= red ? 2 : w >= yellow ? 1 : 0;

  // Stärkster Wind zwischen Startplatz und Flughöhe
  function maxWind(profile, from, to) {
    let best = windAt(profile, to);
    for (let z = from + 10; z < to; z += 25) { const w = windAt(profile, z); if (w.speed > best.speed) best = w; }
    return best;
  }

  // Scherwind: starke Zunahme oder Drehung vom Boden bis 300 m über Grund
  function shear(profile, lim = LIMITS) {
    if (!profile.surface) return null;
    const ground = fromVec(profile.surface);
    let best = null;
    for (const z of [80, 120, 150, 200, 300]) {
      const w = windAt(profile, profile.ground + z), up = w.speed - ground.speed;
      if (up >= (z <= 150 ? lim.shear150 : lim.shear300) && (!best || w.speed > best.speed + 2)) best = { z, speed: w.speed, ground: ground.speed };
    }
    if (best) return best;
    const w = windAt(profile, profile.ground + 150), turn = Math.abs((w.dir - ground.dir + 540) % 360 - 180);
    return turn >= lim.turn && ground.speed >= 8 && w.speed >= 8 ? { z: 150, speed: w.speed, ground: ground.speed, from: ground.dir, to: w.dir } : null;
  }

  // Spürbare Thermik ist nie "ruhig": ab der Gelb-Grenze mindestens mäßig, ab der Rot-Grenze unruhig
  function calmLevel(score, thermal, amsl, therm = LIMITS.therm) {
    const floor = !thermal || amsl >= thermal.top ? 0 : thermLevel(thermal.w, therm);
    return Math.max(calmClass(score), floor);
  }

  // Alle Höhen durchrechnen und die schnellste und die ruhigste wählen.
  // floor = tiefste vorschlagbare Höhe über Meer (Gelände plus Sicherheitsabstand)
  function compareHeights(opts) {
    const { pts, profile, startElev, airspeed, thermal, therm, floor = -Infinity, min = 100, max = 1000, step = 50 } = opts;
    const rows = [];
    for (let agl = min; agl <= max; agl += step) {
      const amsl = startElev + agl, r = roughness(profile, startElev, agl, thermal);
      rows.push({ agl, amsl, wind: r.wind, hours: pts.length > 1 ? flight(pts, airspeed, r.wind).hours : null, rough: r.score,
        calm: calmLevel(r.score, thermal, amsl, therm), low: amsl < floor, unsure: windUnsure(profile, amsl) });
    }
    const usable = rows.filter(r => !r.low && !r.unsure);
    const flyable = usable.filter(r => r.hours != null);
    const fastest = flyable.length ? flyable.reduce((a, b) => b.hours < a.hours - 1 / 120 ? b : a) : null; // unter 30 s Gewinn bleibt man tiefer
    // Als ruhigste Höhe nur ab 150 m über Start, und nur wenn die Strecke dort fliegbar ist
    const calmPool = usable.filter(r => r.agl >= 150 && (pts.length < 2 || r.hours != null));
    const best = calmPool.length ? calmPool.reduce((a, b) => b.calm < a.calm || (b.calm === a.calm && b.rough < a.rough - 0.5) ? b : a) : null;
    // Die „beste“ Höhe ist noch kein Vorschlag: nicht, wenn es dort so stark weht wie Trimmer langsam oder sie unruhig ist
    const noCalm = !best ? null : best.wind.speed >= airspeed ? 'wind' : best.calm === 2 ? 'rough' : null;
    return { rows, fastest, calmest: noCalm ? null : best, noCalm };
  }

  // Reichweite um den Start: hours = Flugzeit ohne Reserve. back = hin und zurück, sonst nur hin.
  // points: [Osten, Norden] in km vom Start je Richtung; min/max: kleinster und größter Abstand vom Start;
  // around: in jede Richtung erreichbar (bei „nur hin“ liegt der Start sonst außerhalb der Linie)
  function range(airspeed, wind, hours, back) {
    if (!(hours > 0) || !(airspeed > 0)) return null;
    const w = wind && wind.speed ? toVec(wind.speed, wind.dir) : { u: 0, v: 0 };
    const points = [];
    for (let b = 0; b < 360; b += 5) {
      const sin = Math.sin(b * RAD), cos = Math.cos(b * RAD);
      if (back) {
        const out = groundSpeed(airspeed, b, wind), home = groundSpeed(airspeed, (b + 180) % 360, wind);
        const d = out && home ? hours / (1 / out + 1 / home) : 0;
        points.push([d * sin, d * cos]);
      } else points.push([hours * (airspeed * sin + w.u), hours * (airspeed * cos + w.v)]);
    }
    const far = points.map(p => Math.hypot(p[0], p[1])), speed = wind ? wind.speed : 0;
    // bei „nur hin“ aus der Formel, damit der Wert nicht von den Stützpunkten abhängt
    const min = back ? Math.min(...far) : hours * Math.max(0, airspeed - speed);
    const max = back ? Math.max(...far) : hours * (airspeed + speed);
    return { points, min, max, around: back ? min > 0 : speed < airspeed };
  }

  // ---------- Sonne ----------
  // Auf- und Untergang sowie bürgerliche Dämmerung (ms, UTC) für den Tag um die Mittagszeit t
  function sunTimes(t, lat, lon) {
    const J2000 = 2451545, J0 = 0.0009, lw = -lon * RAD, phi = lat * RAD;
    const d = t / 86400000 - 0.5 + 2440588 - J2000;
    const n = Math.round(d - J0 - lw / (2 * Math.PI));
    const ds = J0 + lw / (2 * Math.PI) + n;
    const M = RAD * (357.5291 + 0.98560028 * ds);
    const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    const lambda = M + C + RAD * 102.9372 + Math.PI;
    const dec = Math.asin(Math.sin(lambda) * Math.sin(RAD * 23.4397));
    const transit = x => J2000 + x + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * lambda);
    const noon = transit(ds), ms = j => (j + 0.5 - 2440588) * 86400000;
    const pair = alt => {
      const cos = (Math.sin(alt * RAD) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
      if (cos < -1 || cos > 1) return [null, null]; // Mitternachtssonne oder Polarnacht
      const set = transit(J0 + (Math.acos(cos) + lw) / (2 * Math.PI) + n);
      return [ms(noon - (set - noon)), ms(set)];
    };
    const [rise, set] = pair(-0.833), [dawn, dusk] = pair(-6);
    return { rise, set, dawn, dusk };
  }

  // ---------- Suche ----------
  const fold = s => String(s || '').toLowerCase().replace(/ß/g, 'ss').replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  // Eingaben wie "48.53611, 9.43694" oder "48,536 9,437"; je mindestens zwei Nachkommastellen
  function parseCoords(text) {
    const m = String(text).trim().match(/^(-?\d{1,2}[.,]\d{2,})(?:\s*[,;]\s*|\s+)(-?\d{1,3}[.,]\d{2,})$/);
    if (!m) return null;
    const lat = Number(m[1].replace(',', '.')), lon = Number(m[2].replace(',', '.'));
    return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
  }

  // Deutsche Namen für Städte, die in den Daten anders heißen
  const ALIASES = {
    muenchen: 'munich', koeln: 'cologne', nuernberg: 'nuremberg', hannover: 'hanover', wien: 'vienna', zuerich: 'zurich', genf: 'geneva',
    mailand: 'milan', rom: 'rome', venedig: 'venice', florenz: 'florence', neapel: 'naples', prag: 'prague', warschau: 'warsaw',
    krakau: 'krakow', breslau: 'wroclaw', danzig: 'gdansk', kopenhagen: 'copenhagen', bruessel: 'brussels', antwerpen: 'antwerp',
    luettich: 'liege', luxemburg: 'luxembourg', strassburg: 'strasbourg', nizza: 'nice', lissabon: 'lisbon', athen: 'athens',
    belgrad: 'belgrade', bukarest: 'bucharest', laibach: 'ljubljana', pressburg: 'bratislava', moskau: 'moscow', goeteborg: 'gothenburg'
  };
  const TYPE_ORDER = 'LMSGHO';

  // Plätze im Format [Kennung, Name, lat, lon, Typ, Höhe, Land, Ort]; types = in den Einstellungen gewählte Arten
  function searchFields(fields, query, limit = 8, types = null) {
    const q = fold(query).trim();
    if (q.length < 2) return [];
    const terms = [q];
    for (const [german, other] of Object.entries(ALIASES)) if (german === q || (q.length >= 4 && german.startsWith(q))) terms.push(other);
    const hits = [];
    for (const f of fields) {
      const code = fold(f[0]), name = fold(f[1]), town = fold(f[7]);
      let rank = null;
      if (code === q) rank = 0;
      else if (code.startsWith(q)) rank = 1;
      else if (terms.some(t => town.startsWith(t) || name.startsWith(t))) rank = 2;
      else if (terms.some(t => name.includes(t) || town.includes(t))) rank = 3;
      if (rank == null) continue;
      // Flugplätze vor Heliports und abgewählten Arten
      const minor = f[4] === 'H' || f[4] === 'O' || (types && !types.includes(f[4])) ? 1 : 0;
      hits.push([rank, minor, f[6] === 'DE' ? 0 : 1, TYPE_ORDER.indexOf(f[4]), f]);
    }
    return hits.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3]).slice(0, limit).map(h => h[4]);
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

  // ---------- Route als Link ----------
  // Die Route steckt im Teil hinter „#“, der nie an einen Server geht: #route=<base64url von JSON>
  const SHARE_POINTS = 200;
  function encodeShare({ start, points, closed }, height, departure) {
    const point = p => [+p.lat.toFixed(5), +p.lon.toFixed(5), ...(p.name ? [p.name] : [])];
    const data = { v: 1, p: [start, ...points].map(point), c: closed ? 1 : 0, h: height, ...(departure ? { t: Math.round(departure / 60e3) } : {}) };
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  // Ein Link kommt von Fremden: alles prüfen, nur bekannte Felder übernehmen; sonst null
  function decodeShare(code) {
    try {
      if (typeof code !== 'string' || code.length > 20000 || !/^[\w-]+$/.test(code)) return null;
      const raw = atob(code.replace(/-/g, '+').replace(/_/g, '/'));
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(raw, c => c.charCodeAt(0))));
      if (data.v !== 1 || !Array.isArray(data.p) || !data.p.length || data.p.length > SHARE_POINTS) return null;
      const within = (v, max) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max;
      const list = data.p.map(p => {
        if (!Array.isArray(p) || !within(p[0], 85) || !within(p[1], 180)) throw new Error('Punkt');
        // Steuer- und Richtungszeichen raus, Länge begrenzt
        const name = typeof p[2] === 'string' ? Array.from(p[2].replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFE\uFFFF]/gu, '')).slice(0, 60).join('').trim() : '';
        return { lat: p[0], lon: p[1], ...(name ? { name } : {}) };
      });
      const [start, ...points] = list;
      return {
        route: { start, points, closed: data.c === 1 && points.length > 0 },
        height: Number.isInteger(data.h) && data.h >= 100 && data.h <= 1000 ? data.h : null,
        departure: within(data.t, 1e8) && data.t > 0 ? data.t * 60e3 : null
      };
    } catch { return null; }
  }

  // ---------- Bild zum Teilen ----------
  // Ausschnitt so wählen, dass die Route das Bild füllt: Das Format folgt der Route (in Grenzen), der Maßstab ist stufenlos.
  // Unten bleibt ein Streifen für Beschriftung und Quellenangabe frei. Maße in Punkten; z = Kachelstufe, f = deren Vergrößerung.
  const PICTURE = { width: 420, pad: 20, strip: 68, minRatio: 0.7, maxRatio: 1.25, maxZoom: 15 };
  function pictureFrame(points) {
    const { width, pad, strip, minRatio, maxRatio, maxZoom } = PICTURE;
    const xy = points.map(p => {
      const sin = Math.sin(p.lat * RAD);
      return [(p.lon + 180) / 360 * 256, (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * 256];
    });
    const xs = xy.map(p => p[0]), ys = xy.map(p => p[1]);
    const bw = Math.max(...xs) - Math.min(...xs), bh = Math.max(...ys) - Math.min(...ys), inner = width - 2 * pad;
    const height = Math.round(Math.min(maxRatio * width, Math.max(minRatio * width, (bw ? inner * bh / bw : maxRatio * width) + pad + strip)));
    const scale = Math.min(2 ** maxZoom, bw ? inner / bw : Infinity, bh ? (height - pad - strip) / bh : Infinity);
    const z = Math.max(0, Math.floor(Math.log2(scale))), f = scale / 2 ** z, n = 2 ** z;
    // linke obere Ecke in Kachelpunkten der Stufe z
    const left = (Math.min(...xs) + Math.max(...xs)) / 2 * n - width / 2 / f;
    const top = (Math.min(...ys) + Math.max(...ys)) / 2 * n - (pad + height - strip) / 2 / f;
    return { width, height, z, f, left, top, at: xy.map(([x, y]) => [(x * n - left) * f, (y * n - top) * f]) };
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
    toVec, fromVec, profileAt, surfaceAt, windAt, windUnsure, PRESSURE, NEAR, tilePixel, terrarium, surfaceHeight, peaks, loadError, sunTimes, calmLevel, LIMITS, windLevel, thermLevel, maxWind, shear,
    groundSpeed, range, tailwind, flight, fuel, thermalStrength, thermalAt, roughness, calmClass, compareHeights,
    fold, parseCoords, searchFields, named, encodeShare, decodeShare, pictureFrame, toXctsk, toGpx, toKml, toCup, cupAngle
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Logic = api;
})(this);
