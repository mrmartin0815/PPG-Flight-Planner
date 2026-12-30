// Netz und Speicher. Winddaten und Gelände kommen von Open-Meteo, Flugplätze aus data/airfields.json.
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
    icon_seamless: { name: 'DWD ICON', note: 'Empfohlen. Um Deutschland fein aufgelöst, etwa 7 Tage.' },
    ecmwf_ifs025: { name: 'ECMWF IFS', note: 'Europäisches Globalmodell, gröber und mit weniger Höhenstufen, 7 Tage.' },
    meteofrance_seamless: { name: 'Météo-France AROME/ARPEGE', note: 'Fein um Frankreich, reicht nur etwa 4 Tage.' },
    gfs_seamless: { name: 'NOAA GFS', note: 'US-Globalmodell, in Europa gröber, 7 Tage.' },
    ukmo_seamless: { name: 'UK Met Office', note: 'Globalmodell, fein um Großbritannien, 7 Tage.' }
  };

  async function json(url) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 20000);
    try {
      const r = await fetch(url, { signal: ctl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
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

  // Wind vom gewählten Modell; die Werte für die Thermik liefert nur GFS vollständig
  const weather = (p, model) => cached(`w${model},${p.lat.toFixed(2)},${p.lon.toFixed(2)}`, 30 * 60e3, async () => {
    const [wind, thermal] = await Promise.all([
      json(forecastUrl(p, model, WIND)),
      json(forecastUrl(p, 'gfs_seamless', THERMAL)).catch(() => null)
    ]);
    return { wind, thermal, loaded: Date.now() };
  });

  // Geländehöhe in Metern über Meer für bis zu 100 Punkte
  const elevations = points => {
    const lat = points.map(p => p.lat.toFixed(5)).join(','), lon = points.map(p => p.lon.toFixed(5)).join(',');
    return cached(`e${lat};${lon}`, 24 * 3600e3, async () => (await json(`${API}/elevation?latitude=${lat}&longitude=${lon}`)).elevation);
  };

  const airfields = () => cached('airfields', Infinity, () => json('data/airfields.json'));

  const store = {
    get(key, fallback) {
      try { const v = JSON.parse(localStorage.getItem('ppg.' + key)); return v == null ? fallback : v; }
      catch { return fallback; }
    },
    set(key, value) { try { localStorage.setItem('ppg.' + key, JSON.stringify(value)); return true; } catch { return false; } }
  };

  window.Data = { MODELS, weather, elevations, airfields, store, DAYS };
})();
