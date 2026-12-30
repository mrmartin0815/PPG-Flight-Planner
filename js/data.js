// Netz und Speicher. Winddaten kommen von Open-Meteo, das Gelände aus den AWS Terrain Tiles, Flugplätze aus data/airfields.json.
(function () {
  'use strict';
  const API = 'https://api.open-meteo.com/v1';
  const WIND = [
    'wind_gusts_10m',
    ...Logic.NEAR.flatMap(z => [`wind_speed_${z}m`, `wind_direction_${z}m`]),
    ...Logic.PRESSURE.flatMap(p => [`wind_speed_${p}hPa`, `wind_direction_${p}hPa`, `geopotential_height_${p}hPa`])
  ];
  const THERMAL = ['boundary_layer_height', 'sensible_heat_flux', 'latent_heat_flux', 'temperature_2m'];
  const DAYS = 7;

  // Wettermodelle zur Wahl. Alle liefern Bodenwind, Böen und Höhenwind (geprüft am 30.12.2026).
  const MODELS = {
    icon_seamless: { name: 'DWD ICON (D2, EU, Global)', note: 'Empfohlen. In Mitteleuropa fein aufgelöst, etwa 7 Tage. Mehr dazu auf der Infoseite.' },
    ecmwf_ifs025: { name: 'ECMWF IFS', note: 'Europäisches Globalmodell, gröber und mit weniger Höhenstufen, 7 Tage.' },
    meteofrance_seamless: { name: 'Météo-France AROME/ARPEGE', note: 'Fein um Frankreich, reicht nur etwa 4 Tage.' },
    gfs_seamless: { name: 'NOAA GFS', note: 'US-Globalmodell, in Europa gröber, 7 Tage.' },
    ukmo_seamless: { name: 'UK Met Office', note: 'Globalmodell, fein um Großbritannien, 7 Tage. Ab dem dritten Tag weniger Höhenstufen.' }
  };

  async function json(url) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 20000);
    try {
      const r = await fetch(url, { signal: ctl.signal });
      if (!r.ok) {
        const body = await r.json().catch(() => null);
        throw Object.assign(new Error('HTTP ' + r.status), { status: r.status, reason: body && body.reason });
      }
      return await r.json();
    } finally { clearTimeout(timer); }
  }

  const forecastUrl = (p, model, vars) => `${API}/forecast?latitude=${p.lat.toFixed(3)}&longitude=${p.lon.toFixed(3)}`
    + `&models=${model}&hourly=${vars.join(',')}&wind_speed_unit=kmh&timeformat=unixtime&forecast_days=${DAYS}`;

  const cache = new Map();
  function cached(key, maxAge, load) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < maxAge) return hit.value;
    const value = load();
    cache.set(key, { at: Date.now(), value });
    value.catch(() => cache.delete(key));
    return value;
  }

  // Wind vom gewählten Modell; die Werte für die Thermik liefert nur GFS vollständig.
  // Beide werden getrennt gemerkt, damit eine gescheiterte Thermikabfrage neu versucht wird.
  async function weather(p, model) {
    const at = `${p.lat.toFixed(2)},${p.lon.toFixed(2)}`;
    const [wind, thermal] = await Promise.all([
      cached(`w${model},${at}`, 30 * 60e3, async () => ({ data: await json(forecastUrl(p, model, WIND)), loaded: Date.now() })),
      cached(`t${at}`, 30 * 60e3, () => json(forecastUrl(p, 'gfs_seamless', THERMAL))).catch(() => null)
    ]);
    return { wind: wind.data, thermal, loaded: wind.loaded };
  }

  // Bodenwind und Böen am Startplatz
  const surface = (p, model) => cached(`s${model},${p.lat.toFixed(3)},${p.lon.toFixed(3)}`, 30 * 60e3,
    () => json(forecastUrl(p, model, ['wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m'])));

  // Geländehöhen aus den freien "Terrain Tiles" bei AWS: Bildkacheln, deren Farben die Höhe enthalten.
  // Anders als eine Abfrage je Punkt zählt das gegen kein Kontingent.
  const TILES = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
  const ZOOM = 11; // etwa 50 m je Pixel in Mitteleuropa
  const tiles = new Map();

  async function loadTile(x, y) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 20000);
    try {
      const r = await fetch(`${TILES}/${ZOOM}/${x}/${y}.png`, { signal: ctl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      // Farbwerte unverändert lesen, sonst stimmen die Höhen nicht
      const image = await createImageBitmap(await r.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 256;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(image, 0, 0);
      const rgba = ctx.getImageData(0, 0, 256, 256).data, heights = new Int16Array(65536);
      for (let i = 0; i < 65536; i++) heights[i] = Math.round(Logic.surfaceHeight(Logic.terrarium(rgba[4 * i], rgba[4 * i + 1], rgba[4 * i + 2])));
      return heights;
    } finally { clearTimeout(timer); }
  }

  function tile(x, y) {
    const key = x + '/' + y;
    let t = tiles.get(key);
    if (!t) {
      t = loadTile(x, y);
      tiles.set(key, t);
      t.catch(() => tiles.delete(key));
      if (tiles.size > 120) tiles.delete(tiles.keys().next().value);
    }
    return t;
  }

  // Geländehöhe in Metern über Meer für beliebig viele Punkte
  const elevations = points => Promise.all(points.map(p => {
    const at = Logic.tilePixel(p.lat, p.lon, ZOOM);
    return tile(at.x, at.y).then(h => h[at.py * 256 + at.px]);
  }));

  const airfields = () => cached('airfields', Infinity, () => json('data/airfields.json'));

  const store = {
    get(key, fallback) {
      try { const v = JSON.parse(localStorage.getItem('ppg.' + key)); return v == null ? fallback : v; }
      catch { return fallback; }
    },
    set(key, value) { try { localStorage.setItem('ppg.' + key, JSON.stringify(value)); return true; } catch { return false; } }
  };

  window.Data = { MODELS, weather, surface, elevations, airfields, store, DAYS };
})();
