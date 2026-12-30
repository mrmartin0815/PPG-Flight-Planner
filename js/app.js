/* global L, Logic, Data */
(function () {
  'use strict';

  const VERSION = '1.68'; // bei jeder Veröffentlichung zusammen mit NAME in sw.js erhöhen
  const $ = s => document.querySelector(s);
  const store = Data.store;

  // Zahl und Einheit bleiben beim Umbruch in einer Zeile (nur für die Anzeige)
  const glue = text => text.replace(/(\d) (?=(?:km\/h|km|m\/s|m|L\/h|L|h|min)(?![\p{L}\d]))/gu, '$1\u00a0');

  // Kleines DOM-Hilfsmittel. Texte laufen immer über textContent, nie über innerHTML.
  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (k === 'class') n.className = v;
      else if (k in n && typeof v !== 'string') n[k] = v;
      else n.setAttribute(k, v);
    }
    n.append(...kids.flat().filter(k => k != null && k !== false).map(k => typeof k === 'string' ? glue(k) : k));
    return n;
  }

  // ---------- Zustand ----------
  const TYPES = { L: 'Große Flughäfen', M: 'Mittlere Flughäfen', S: 'Kleine Flugplätze', G: 'Graspisten', H: 'Heliports', O: 'Sonstige (Ballon, Wasser)' };
  let wings = store.get('wings', [{ id: 'w1', name: 'Ozone Spyder 4', closed: 40, open: 50, burn: 4, burnOpen: 5, tank: 11.5 }]);
  // Die unveränderte frühere Vorgabe (4,5 L/h) auf die neuen Verbrauchswerte heben; eigene Werte bleiben
  for (const w of wings) {
    if (w.id === 'w1' && w.name === 'Ozone Spyder 4' && w.burn === 4.5 && w.burnOpen == null && w.tank === 11.5) {
      Object.assign(w, { burn: 4, burnOpen: 5 });
      store.set('wings', wings);
    }
  }
  let wingId = store.get('wingId', wings[0] && wings[0].id);
  let reserveMin = store.get('reserve', 30);
  let limits = { ...Logic.LIMITS, ...store.get('limits', {}) };
  // Windgrenzen gelten je Schirm; Thermik und Scherwind (in limits) für alle.
  // Schirme von früher bekommen einmal die bisher gemeinsamen Werte.
  const WIND_LIMITS = [['ground', 'Bodenwind'], ['gust', 'Böen'], ['spread', 'Böigkeit'], ['alt', 'Höhenwind']];
  const windLimits = from => Object.fromEntries(WIND_LIMITS.map(([k]) => [k, from[k].slice()]));
  if (wings.some(w => !w.limits)) {
    for (const w of wings) w.limits = w.limits || windLimits(limits);
    store.set('wings', wings);
  }
  let nilWind = false; // Nullwind: ohne Wetterdaten rechnen; beim Start immer aus
  let types = store.get('types', ['L', 'M', 'S', 'G']);
  let favs = store.get('favs', []);
  let routes = store.get('routes', []);
  let route = store.get('current', { start: null, points: [], closed: false });
  let height = store.get('height', 300);
  let aviation = store.get('units', 'metric') === 'aviation'; // Knoten und Fuß
  let useTerrain = store.get('terrain', true); // aus: nur die Höhe des Startplatzes laden
  let model = store.get('model', 'icon_seamless');
  if (!Data.MODELS[model]) model = 'icon_seamless';
  let fields = [];
  const history = [];
  let selected = null; // Index des ausgewählten Wegpunkts

  const SUGGEST = 100; // Vorschläge ab so vielen Metern über dem höchsten Geländepunkt (Entscheidung: Verantwortung beim Piloten)
  let wx = null, wxState = 'idle', wxKey = '', wxAt = null, wxError = '';
  let startWx = null, startKey = ''; // Bodenwind am Startplatz
  let startElev = null, terrain = null, groundState = 'idle', routeSeq = 0; // Gelände: idle, loading, ok, error

  const wing = () => wings.find(w => w.id === wingId) || wings[0];
  const pts = () => Logic.routePoints(route.start, route.points, route.closed);
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  // ---------- Formate ----------
  const num = (v, d = 1) => v.toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d });
  const km = m => num(m / 1000, m < 100000 ? 1 : 0) + ' km';
  // Einheiten: Gespeichert und gerechnet wird immer in km/h und m, nur Anzeige und Eingabe rechnen um
  const speedUnit = () => aviation ? 'kn' : 'km/h', heightUnit = () => aviation ? 'ft' : 'm';
  const speedFactor = () => aviation ? 1 / 1.852 : 1, heightFactor = () => aviation ? 1 / 0.3048 : 1;
  const speedNum = v => Math.round(v * speedFactor()), heightNum = m => Math.round(m * heightFactor());
  const fmtSpeed = v => `${speedNum(v)} ${speedUnit()}`, fmtHeight = m => `${heightNum(m)} ${heightUnit()}`;
  const oneDigit = v => Math.round(v * speedFactor() * 10) / 10;
  // Eingabefeld für eine Geschwindigkeit: Unverändert bleibt der gespeicherte Wert exakt erhalten
  const speedText = v => String(aviation ? oneDigit(v) : v);
  const speedValue = (text, before) => text === speedText(before) ? before : aviation ? Math.round(+text * 185.2) / 100 : +text;
  const dur = h => {
    if (h == null) return '–';
    const min = Math.round(h * 60);
    return min < 60 ? min + ' min' : Math.floor(min / 60) + ':' + String(min % 60).padStart(2, '0') + ' h';
  };
  const DIR = ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'];
  const dirName = d => DIR[Math.round(d / 45) % 8];
  // Pfeil zeigt, wohin der Wind weht
  const arrow = d => el('span', { class: 'arrow', style: `transform:rotate(${Math.round(d)}deg)` }, lineIcon('M12 4v16M6 14l6 6 6-6'));

  // ---------- Karte ----------
  // Ganz neu auf diesem Gerät (nichts gespeichert, Hinweis noch nie bestätigt): später nach dem Startort fragen.
  // Gemerkt wird das, weil bis dahin schon ein Ausschnitt gespeichert sein kann.
  if (!store.get('view', null) && !route.start && !route.points.length && !store.get('consent', 0)) store.set('welcome', true);
  const view = store.get('view', { lat: 50.3, lon: 10.4, zoom: 5 }); // Übersicht Mitteleuropa
  const map = L.map('map', { zoomControl: false, attributionControl: true }).setView([view.lat, view.lon], view.zoom);
  // Maßstab und Quellenangabe der Karten: am PC unten in den Ecken, am Handy klein über der unteren Leiste
  map.attributionControl.setPrefix(false);
  const scale = L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map);
  const narrow = matchMedia('(max-width: 819px)');
  function placeAttribution() {
    const line = map.attributionControl.getContainer();
    if (narrow.matches) $('#map-notes').append(scale.getContainer(), line);
    else {
      map.attributionControl.setPosition('bottomright');
      scale.setPosition('bottomleft');
    }
  }
  placeAttribution();
  narrow.addEventListener('change', placeAttribution);
  if (matchMedia('(pointer: fine)').matches) L.control.zoom({ position: 'topright' }).addTo(map);

  const LAYERS = {
    map: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }),
    sat: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Bilder © Esri, Maxar, Earthstar Geographics' }),
    topo: L.tileLayer('https://a.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 19, maxNativeZoom: 17, attribution: '© OpenStreetMap, SRTM | © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)' })
  };
  let layer = null;
  function setLayer(id) {
    if (!LAYERS[id]) id = 'map';
    if (layer) map.removeLayer(layer);
    layer = LAYERS[id].addTo(map);
    store.set('layer', id);
    document.querySelectorAll('#layers button').forEach(b => b.setAttribute('aria-pressed', b.dataset.layer === id));
  }

  const rangeLayer = L.layerGroup().addTo(map);
  let rangeOn = false, rangeBack = true; // Reichweite: beim Start der App aus, hin und zurück voreingestellt
  let rangeArea = []; // Punkte der gezeichneten Linien, zum Einpassen der Karte
  const fieldLayer = L.layerGroup().addTo(map), favLayer = L.layerGroup().addTo(map), routeLayer = L.layerGroup().addTo(map);
  const canvas = L.canvas({ tolerance: 10 });

  // Manche Plätze haben keine Kennung, dann steht der Name an ihrer Stelle
  const fieldPoint = f => ({ lat: f[2], lon: f[3], name: f[0] || f[1], title: f[1], field: true });

  function drawFields() {
    fieldLayer.clearLayers();
    if (map.getZoom() < 8) return;
    const b = map.getBounds().pad(0.1);
    let n = 0;
    for (const f of fields) {
      if (!types.includes(f[4]) || !b.contains([f[2], f[3]])) continue;
      L.circleMarker([f[2], f[3]], { renderer: canvas, radius: 7, color: '#fff', weight: 2, fillColor: f[4] === 'H' ? '#7a4bb5' : '#0b5a8a', fillOpacity: 1, bubblingMouseEvents: false })
        .on('click', () => showPlace(fieldPoint(f))).addTo(fieldLayer);
      if (++n >= 700) break;
    }
  }

  const STAR = 'M12 2.6l2.9 6 6.6.9-4.8 4.6 1.2 6.5-5.9-3.2-5.9 3.2 1.2-6.5L2.5 9.5l6.6-.9z';
  function drawFavs() {
    favLayer.clearLayers();
    for (const f of favs) {
      L.marker([f.lat, f.lon], { icon: L.divIcon({ className: '', html: '<div class="fav"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="' + STAR + '"/></svg></div>', iconSize: [30, 30] }), title: f.title || f.name, keyboard: false })
        .on('click', () => showPlace(f)).addTo(favLayer);
    }
  }

  // Ein gemerkter Flugplatz bleibt erkannt, auch wenn eine neue Platzliste ihn leicht verschiebt
  const isFav = p => favs.find(f => { const d = Math.max(Math.abs(f.lat - p.lat), Math.abs(f.lon - p.lon)); return d < 1e-4 || (p.field && d < 0.02 && f.name === p.name); });
  function addFav(p, name) {
    if (!isFav(p)) favs.push({ id: uid(), name: name || p.name, title: name || p.title || p.name, lat: p.lat, lon: p.lon });
    store.set('favs', favs);
    drawFavs();
  }
  function removeFav(p) {
    favs = favs.filter(f => f !== isFav(p));
    store.set('favs', favs);
    drawFavs();
  }

  // Wo die freie Karte beginnt: am PC rechts der Leiste, darüber zählt nur, was dort wirklich im Weg ist
  function freeMap() {
    const wide = innerWidth >= 820, top = $('#top').getBoundingClientRect();
    if (!wide) return { wide, left: 0, top: top.bottom };
    const left = $('#sheet').getBoundingClientRect().right;
    const above = [top, $('#range-box').getBoundingClientRect()].filter(b => b.height && b.right > left);
    return { wide, left, top: Math.max(0, ...above.map(b => b.bottom)) };
  }
  // Kartenfenster rücken so, dass Leiste und Suche sie nicht verdecken
  const popup = (options, p, box) => {
    const { wide, left, top } = freeMap();
    return L.popup({ autoPanPaddingTopLeft: wide ? [left + 10, top + 10] : [10, 120], autoPanPaddingBottomRight: wide ? [70, 40] : [10, 200], ...options }).setLatLng([p.lat, p.lon]).setContent(box).openOn(map);
  };

  // Ort in die Mitte des sichtbaren Kartenteils rücken (neben Seitenleiste bzw. über dem unteren Bereich)
  function centerOn(p, zoom) {
    const { wide, left, top } = freeMap();
    // Höhe des eingeklappten Bereichs (er kann gerade noch nach unten gleiten)
    const bottom = wide ? 0 : $('#summary').offsetHeight + $('#actions').offsetHeight;
    const at = map.project([p.lat, p.lon], zoom).subtract([left / 2, (top - bottom) / 2]);
    // ohne Animation: ein gleich folgendes Popup würde sie sonst abbrechen
    map.setView(map.unproject(at, zoom), zoom, { animate: false });
  }

  // Höhe, die der aufgeklappte Inhalt einnehmen würde
  function fullHeight() {
    const sheet = $('#sheet'), body = $('#body'), was = sheet.classList.contains('open'), height = body.style.height;
    body.style.transition = 'none';
    sheet.classList.add('open');
    body.style.height = '';
    const full = body.offsetHeight;
    sheet.classList.toggle('open', was);
    body.style.height = height;
    void body.offsetHeight;
    body.style.transition = '';
    return full;
  }

  // Weich auf- oder zuklappen, ausgehend von der aktuellen Höhe
  let settle = null;
  function setSheet(open) {
    const sheet = $('#sheet'), body = $('#body');
    const from = body.offsetHeight, to = open ? fullHeight() : 0;
    clearTimeout(settle);
    body.style.transition = 'none';
    body.style.height = from + 'px';
    sheet.classList.toggle('open', open);
    $('#summary').setAttribute('aria-expanded', open);
    void body.offsetHeight; // Ausgangshöhe übernehmen, erst dann animieren
    body.style.transition = '';
    body.style.height = to + 'px';
    settle = setTimeout(() => { body.style.height = ''; }, 320);
  }

  // Der Bereich folgt dem Finger und rastet beim Loslassen ein
  function startDrag(y) {
    const body = $('#body'), from = body.offsetHeight, full = fullHeight();
    clearTimeout(settle);
    $('#sheet').classList.add('dragging');
    body.style.height = from + 'px';
    const wasOpen = $('#sheet').classList.contains('open');
    let last = y;
    const trail = [{ y, t: performance.now() }]; // Positionen der letzten 100 ms für den Schwung
    return {
      move(now) {
        const t = performance.now();
        last = now;
        trail.push({ y: now, t });
        while (trail.length > 2 && t - trail[0].t > 100) trail.shift();
        body.style.height = Math.min(full, Math.max(0, from - (now - y))) + 'px';
      },
      end() {
        const first = trail[0], dt = performance.now() - first.t;
        const speed = dt > 0 && dt < 200 ? (last - first.y) / dt : 0, way = last - y;
        // Schwung entscheidet, sonst eine deutliche Strecke, sonst zurück in die alte Stellung
        const open = Math.abs(speed) > 0.3 ? speed < 0 : Math.abs(way) > 60 ? way < 0 : wasOpen;
        $('#sheet').classList.remove('dragging');
        setSheet(open);
      }
    };
  }

  // Popup zu einem Flugplatz, Favoriten oder Suchtreffer
  function showPlace(p, autoPan = true) {
    const fav = isFav(p);
    const act = (label, fn) => el('button', { class: 'btn', onclick: () => { map.closePopup(); fn(); } }, label);
    const box = el('div', { class: 'pop' },
      el('b', {}, p.title || p.name),
      el('small', {}, p.title && p.title !== p.name ? p.name : `${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}`),
      el('div', {},
        act('Als Startplatz', () => setStart(p)),
        route.start && act('Zur Route hinzufügen', () => addPoint(p)),
        fav ? act('Aus Favoriten entfernen', () => removeFav(p)) : act([lineIcon(STAR, 'star'), 'Als Favorit merken'], () => addFav(p))));
    popup({ offset: [0, -4], autoPan }, p, box);
  }

  // ---------- Eigener Standort ----------
  const meLayer = L.layerGroup().addTo(map);
  function flash(text) {
    $('#hint').textContent = text;
    setTimeout(render, 6000);
  }
  function locate({ found, failed = flash } = {}) {
    const button = $('#btn-locate');
    if (!navigator.geolocation) { failed('Dieses Gerät liefert keinen Standort.'); return; }
    button.disabled = true;
    navigator.geolocation.getCurrentPosition(pos => {
      button.disabled = false;
      const p = { lat: pos.coords.latitude, lon: pos.coords.longitude, title: 'Mein Standort' };
      meLayer.clearLayers();
      L.circle([p.lat, p.lon], { radius: pos.coords.accuracy, weight: 1, color: '#1a73e8', fillOpacity: 0.12, interactive: false }).addTo(meLayer);
      L.circleMarker([p.lat, p.lon], { radius: 9, weight: 3, color: '#fff', fillColor: '#1a73e8', fillOpacity: 1, bubblingMouseEvents: false })
        .on('click', () => showPlace(p)).addTo(meLayer);
      map.closePopup();
      centerOn(p, Math.max(map.getZoom(), 13));
      found?.(p);
    }, err => {
      button.disabled = false;
      failed(err.code === 1 ? 'Standort gesperrt. Erlaube der Seite in den Browser-Einstellungen den Zugriff.' : 'Standort nicht gefunden. Ist die Ortung eingeschaltet?');
    }, { enableHighAccuracy: true, timeout: 20000, maximumAge: 30000 });
  }

  // ---------- Route ändern ----------
  const snapshot = () => JSON.stringify(route);
  function remember() {
    history.push(snapshot());
    if (history.length > 60) history.shift();
  }
  function changed() {
    selected = null;
    profileAt = null;
    store.set('current', route);
    drawRoute();
    update();
  }
  function edit(fn) { remember(); fn(); changed(); }
  function undo() {
    if (!history.length) return;
    route = JSON.parse(history.pop());
    map.closePopup();
    changed();
  }
  const clean = p => ({ lat: p.lat, lon: p.lon, ...(p.name ? { name: p.name } : {}) });
  const setStart = p => edit(() => { route.start = clean(p); });
  const addPoint = p => edit(() => { route.points.push(clean(p)); });
  const insertPoint = (i, p) => edit(() => { route.points.splice(i, 0, clean(p)); });
  const removePoint = i => edit(() => { route.points.splice(i, 1); if (!route.points.length) route.closed = false; });

  const icon = (cls, text, size) => L.divIcon({ className: '', html: `<div class="${cls}">${text}</div>`, iconSize: [size, size] });

  // Mitte eines Abschnitts, so wie er auf der Karte gezeichnet ist
  const midpoint = (a, b) => map.layerPointToLatLng(map.latLngToLayerPoint([a.lat, a.lon]).add(map.latLngToLayerPoint([b.lat, b.lon])).divideBy(2));

  function drawRoute() {
    routeLayer.clearLayers();
    if (!route.start) return;
    const all = pts();
    const line = all.map(p => [p.lat, p.lon]);
    const lines = [], mids = []; // werden beim Ziehen mitbewegt
    if (all.length > 1) {
      lines.push(L.polyline(line, { color: '#fff', weight: 8, opacity: 0.9, interactive: false }).addTo(routeLayer));
      lines.push(L.polyline(line, { color: '#d6006c', weight: 4, interactive: false }).addTo(routeLayer));
    }
    // Vorschau während des Ziehens: Linie, „+“-Griffe und Strecke folgen dem Punkt
    const preview = (start, points) => {
      const now = Logic.routePoints(start, points, route.closed);
      lines.forEach(l => l.setLatLngs(now.map(p => [p.lat, p.lon])));
      mids.forEach(({ marker, i }) => marker.setLatLng(midpoint(now[i], now[i + 1])));
      if (now.length > 1) $('#k-dist').textContent = km(Logic.totalDistance(now));
    };
    const dragged = m => { const q = m.getLatLng(); return { lat: q.lat, lon: q.lng }; };
    for (let i = 0; i + 1 < all.length; i++) {
      const a = all[i], b = all[i + 1];
      // breite unsichtbare Linie: Antippen fügt an dieser Stelle einen Punkt ein
      L.polyline([[a.lat, a.lon], [b.lat, b.lon]], { weight: 24, opacity: 0, bubblingMouseEvents: false })
        .on('click', e => tap(e, () => insertPoint(i, { lat: e.latlng.lat, lon: e.latlng.lng }))).addTo(routeLayer);
      const pa = map.latLngToLayerPoint([a.lat, a.lon]), pb = map.latLngToLayerPoint([b.lat, b.lon]);
      if (pa.distanceTo(pb) > 80) {
        const mid = midpoint(a, b);
        // nicht ziehbar: wer hier zieht, will meist die Karte verschieben
        const handle = L.marker(mid, { icon: icon('mid-handle', '', 34), keyboard: false, title: 'Punkt einfügen' }).addTo(routeLayer)
          .on('click', () => insertPoint(i, { lat: mid.lat, lon: mid.lng }));
        mids.push({ marker: handle, i });
      }
    }
    route.points.forEach((p, i) => {
      const m = L.marker([p.lat, p.lon], { icon: icon('pin' + (selected === i ? ' sel' : ''), i + 1, 30), draggable: true, zIndexOffset: 500, title: `Punkt ${i + 1}` }).addTo(routeLayer);
      m.on('drag', () => preview(route.start, route.points.map((x, k) => k === i ? dragged(m) : x)));
      m.on('dragend', () => { const q = dragged(m); edit(() => { route.points[i] = q; }); });
      m.on('click', () => pointMenu(i));
    });
    const s = L.marker([route.start.lat, route.start.lon], { icon: icon('pin start', 'S', 34), draggable: true, zIndexOffset: 900, title: 'Startplatz' }).addTo(routeLayer);
    s.on('drag', () => preview(dragged(s), route.points));
    s.on('dragend', () => setStart(dragged(s)));
    s.on('click', startMenu);
  }

  function pointMenu(i) {
    selected = i;
    const p = route.points[i];
    const box = el('div', { class: 'pop' },
      el('b', {}, `Punkt ${i + 1}` + (p.name ? ` (${p.name})` : '')),
      el('small', {}, 'Zum Verschieben ziehen'),
      el('div', {}, el('button', { class: 'btn', onclick: () => { map.closePopup(); removePoint(i); } }, 'Punkt löschen')));
    popup({ offset: [0, -12] }, p, box).on('remove', () => { if (selected === i) selected = null; });
  }

  function startMenu() {
    const p = route.start;
    const act = (label, fn) => el('button', { class: 'btn', onclick: () => { map.closePopup(); fn(); } }, label);
    const box = el('div', { class: 'pop' },
      el('b', {}, 'Startplatz' + (p.name ? `: ${p.name}` : '')),
      el('small', {}, startElev != null ? `${fmtHeight(startElev)} über Meer` : 'Zum Verschieben ziehen'),
      el('div', {},
        route.points.length > 0 && !route.closed && act('Zurück zum Start', () => edit(() => { route.closed = true; })),
        isFav(p) ? act('Aus Favoriten entfernen', () => removeFav(p)) : act([lineIcon(STAR, 'star'), 'Als Favorit merken'], () => nameDialog(p.name || '', n => addFav(p, n))),
        act('Route löschen', clearRoute)));
    popup({ offset: [0, -14] }, p, box);
  }

  const clearRoute = () => edit(() => { route = { start: null, points: [], closed: false }; });

  // Ungewollte Punkte vermeiden: Ein Klick, der nur das Nachgleiten der Karte anhält, zählt nicht,
  // und ein Punkt entsteht erst, wenn kein zweiter Klick folgt (Doppelklick zoomt nur).
  let movedAt = 0, stoppedGlide = false, pending = null;
  map.on('move', () => { movedAt = performance.now(); });
  map.getContainer().addEventListener('pointerdown', () => { stoppedGlide = performance.now() - movedAt < 100; }, true);
  function tap(e, action) {
    if (stoppedGlide) return;
    const at = e.containerPoint;
    if (pending) {
      clearTimeout(pending.timer);
      const second = pending.at.distanceTo(at) < 20;
      if (!second) pending.action();
      pending = null;
      if (second) return;
    }
    pending = { at, action, timer: setTimeout(() => { pending = null; action(); }, 300) };
  }

  let tapHandler = null; // z. B. Favorit auf der Karte markieren
  let popupWasOpen = false;
  map.on('preclick', () => { popupWasOpen = !!document.querySelector('.leaflet-popup'); });
  map.on('click', e => {
    $('#results').hidden = true;
    $('#q').blur();
    if (popupWasOpen || stoppedGlide) return; // erstes Antippen schließt nur das Popup
    const p = { lat: e.latlng.lat, lon: e.latlng.wrap().lng };
    if (tapHandler) { const h = tapHandler; tapHandler = null; update(); h(p); return; }
    tap(e, () => {
      if (!route.start) setStart(p);
      else addPoint(p); // bei geschlossener Route liegt er vor dem Rückweg
    });
  });
  map.on('zoomend', drawRoute);
  map.on('moveend', () => {
    const c = map.getCenter();
    store.set('view', { lat: c.lat, lon: c.wrap().lng, zoom: map.getZoom() });
    drawFields();
  });

  // ---------- Abflugzeit ----------
  const midnight = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const pad = n => String(n).padStart(2, '0');

  // Tag und Uhrzeit in die Felder schreiben; die Tagesliste beginnt immer mit heute
  function showDeparture(ms) {
    const today = midnight(Date.now()), day = $('#day');
    if (!day.options.length || Number(day.options[0].value) !== today) {
      day.replaceChildren();
      // forecast_days zählt in UTC, der letzte Tag wäre nur teilweise vorhanden
      for (let i = 0; i < Data.DAYS - 1; i++) {
        const d = new Date(today);
        d.setDate(d.getDate() + i);
        const label = i === 0 ? 'Heute' : i === 1 ? 'Morgen' : d.toLocaleDateString('de-DE', { weekday: 'short', day: 'numeric', month: 'numeric' });
        day.append(el('option', { value: String(d.getTime()) }, label));
      }
    }
    day.value = String(midnight(ms));
    const t = new Date(ms);
    $('#time').value = pad(t.getHours()) + ':' + pad(t.getMinutes());
    fillTimeList();
  }
  // Auswahlliste für den PC: Viertelstunden, heute erst ab jetzt, dazu die gerade gewählte Zeit
  function fillTimeList() {
    const list = $('#time-list'), day = Number($('#day').value), chosen = $('#time').value;
    const now = new Date(), from = day === midnight(Date.now()) ? now.getHours() * 60 + now.getMinutes() : 0;
    const times = new Set([chosen]);
    for (let m = Math.ceil(from / 15) * 15; m < 24 * 60; m += 15) times.add(pad(Math.floor(m / 60)) + ':' + pad(m % 60));
    const all = [...times].sort(), key = all.join();
    // nur bei Änderungen neu aufbauen, sonst schließt sich eine offene Liste
    if (list.dataset.key !== key) {
      list.dataset.key = key;
      list.replaceChildren(...all.map(v => el('option', { value: v }, v)));
    }
    list.value = chosen;
  }
  function departure() {
    const d = new Date(Number($('#day').value));
    const [h, m] = ($('#time').value || '12:00').split(':').map(Number);
    d.setHours(h, m, 0, 0);
    return d.getTime();
  }
  const thisMinute = () => Math.floor(Date.now() / 60e3) * 60e3;
  // Ein Abflug in der Vergangenheit wird zu "jetzt"; gibt zurück, ob korrigiert wurde
  function keepFuture() {
    const chosen = departure();
    showDeparture(Math.max(chosen, thisMinute()));
    return chosen < thisMinute();
  }

  // ---------- Wetter und Gelände ----------
  function resetGround() {
    terrain = null;
    startElev = null;
    groundState = route.start ? 'loading' : 'idle';
  }

  async function loadEnvironment() {
    const all = pts(), seq = ++routeSeq;
    resetGround();
    if (!all.length) { wx = null; wxState = 'idle'; wxKey = ''; startWx = null; startKey = ''; return; }
    const c = Logic.center(all), key = model + ',' + c.lat.toFixed(2) + ',' + c.lon.toFixed(2);
    if (!nilWind && (key !== wxKey || wxState === 'error' || (wx && !wx.thermal) || Date.now() - wxAt > 30 * 60e3)) {
      wxKey = key;
      wxState = 'loading';
      wx = null;
      Data.weather(c, model).then(w => {
        if (key !== wxKey) return;
        wx = w; wxState = 'ok'; wxAt = w.loaded; render();
      }, e => {
        if (key !== wxKey) return;
        wxState = 'error'; wxError = Logic.loadError(e, navigator.onLine); render();
      });
    }
    const here = model + ',' + all[0].lat.toFixed(3) + ',' + all[0].lon.toFixed(3);
    if (here !== startKey) { startKey = here; startWx = null; }
    const atStart = nilWind ? null : Data.surface(all[0], model);
    if (atStart) atStart.then(f => { if (here === startKey) { startWx = f; render(); } }, () => { });
    try {
      if (useTerrain || nilWind) {
        // Alle 50 m ein Punkt: Die Kacheln kosten je Punkt nichts. Ohne Gelände nur der Startplatz.
        const samples = useTerrain ? Logic.samplePath(all, 6000, 50) : [];
        const hs = await Data.elevations([all[0], ...samples]);
        if (seq !== routeSeq) return;
        startElev = hs[0];
        terrain = useTerrain ? samples.map((s, i) => ({ ...s, elev: hs[i + 1] })) : null;
      } else {
        // Nur der Abflugort: Open-Meteo liefert seine Höhe mit dem Bodenwind gleich mit
        const f = await atStart;
        if (seq !== routeSeq) return;
        if (typeof f.elevation !== 'number') throw new Error('keine Höhe');
        startElev = Math.round(f.elevation);
      }
      groundState = 'ok';
    } catch {
      if (seq !== routeSeq) return;
      groundState = 'error';
    }
    render();
  }

  let envTimer = null;
  function update() {
    routeSeq++; // alte Antworten passen nicht mehr zur Route
    resetGround();
    render();
    clearTimeout(envTimer);
    envTimer = setTimeout(loadEnvironment, 400);
  }

  // ---------- Anzeige ----------
  function render() {
    const all = pts(), w = wing(), has = all.length > 1;
    const base = startElev;
    const profile = wx && !nilWind ? Logic.profileAt(wx.wind, departure()) : null;
    const wind = profile && base != null ? Logic.windAt(profile, base + height) : null;
    const fc = has && w ? Logic.flight(all, w.closed, wind) : null;
    const fo = has && w ? Logic.flight(all, w.open, wind) : null;
    const fuelC = fc && Logic.fuel(fc.hours, w.burn, w.tank, reserveMin);
    const fuelO = fo && Logic.fuel(fo.hours, w.burnOpen || w.burn, w.tank, reserveMin);

    $('#hint').textContent = tapHandler ? 'Tippe auf die Karte, um den Favoriten zu markieren'
      : !route.start ? 'Startplatz antippen oder oben suchen'
        : !route.points.length && !rangeOn ? 'Jetzt Wegpunkte antippen' : '';

    $('#summary').classList.toggle('empty', !has);
    $('#k-dist').textContent = has ? km(Logic.totalDistance(all)) : '–';
    $('#k-closed').textContent = fc ? dur(fc.hours) : '–';
    $('#k-open').textContent = fo ? dur(fo.hours) : '–';
    // Beide Trimmerstellungen untereinander; ein Strich, wo die Route so nicht fliegbar ist
    for (const [id, f] of [['#k-fuel-closed', fuelC], ['#k-fuel-open', fuelO]]) {
      $(id).textContent = f ? num(f.used) + ' L' + (id === '#k-fuel-open' && !w.burnOpen ? '*' : '') : '–';
      // gelb: die Reserve wird angegriffen; rot: der Tank reicht nicht oder die Route ist nicht fliegbar
      $(id).classList.toggle('low', !!f && f.state === 'reserve');
      $(id).classList.toggle('warn', !!has && !!w && (!f || f.state === 'empty'));
    }
    $('#k-fuel-same').hidden = !(fuelO && !w.burnOpen);
    // Ohne Wind gerechnete Werte dürfen nicht wie eine Vorhersage aussehen
    const note = nilWind ? 'Nullwind: ohne Wetterdaten gerechnet'
      : !has || !w ? ''
      : !wind ? (wxState === 'loading' || wxState === 'idle' || groundState === 'loading' ? 'Lädt: Zeiten und Benzin noch ohne Wind' : 'Zeiten und Benzin ohne Wind gerechnet')
        : Logic.windUnsure(profile, base + height) ? 'Wind in dieser Höhe unsicher' : '';
    $('#k-note').textContent = note;
    $('#k-note').hidden = !note;
    for (const id of ['#departure', '#sun', '#wind-now']) $(id).hidden = nilWind;
    $('#wind-card').hidden = nilWind && !(fuelC || fuelO);
    $('#wind-title').textContent = nilWind ? 'Benzin' : 'Wind und Benzin';
    // Zugeklappte Kacheln sagen in der Überschrift, was gewählt ist
    $('#wing-info').textContent = w ? w.name : '';
    $('#height-info').textContent = `${fmtHeight(height)} über Start`;
    const day = $('#day').selectedOptions[0];
    $('#when-info').textContent = nilWind ? 'Nullwind' : day ? `${day.textContent}, ${clock(departure())}` : '';
    $('#wind-info').textContent = nilWind ? '' : wind ? `${fmtSpeed(wind.speed)} aus ${dirName(wind.dir)} in Flughöhe` : wxState === 'error' ? 'Keine Winddaten' : '';
    $('#legs-info').textContent = nilWind ? 'Länge, Kurs und Zeit' : 'Gegen- und Rückenwind, Zeit';
    $('#heights-info').textContent = `Wind und Flugzeit bis ${fmtHeight(1000)} über Start`;
    document.querySelectorAll('#weather-mode button').forEach(b => b.setAttribute('aria-pressed', (b.dataset.mode === 'nil') === nilWind));
    $('#k-closed').classList.toggle('warn', !!fc && fc.hours == null);
    $('#k-open').classList.toggle('warn', !!fo && fo.hours == null);

    $('#height').value = height;
    $('#height').style.setProperty('--fill', (height - 100) / 9 + '%');
    $('#height-v').textContent = fmtHeight(height) + (base != null ? ` = ${fmtHeight(base + height)} AMSL` : '');
    $('#profile-unit').textContent = `Gelände (${heightUnit()} AMSL)`;
    $('#btn-close').disabled = !route.points.length;
    $('#btn-close').setAttribute('aria-pressed', route.closed);
    $('#btn-close').title = route.closed ? 'Rückweg zum Start entfernen' : 'Route zurück zum Startplatz schließen';
    $('#btn-undo').disabled = !history.length;
    $('#btn-export').disabled = !has;
    $('#btn-share').disabled = !has;
    $('#btn-fit').disabled = !route.start;
    $('#btn-clear').disabled = !route.start;

    renderWind(all, wind, profile);
    renderLegs(all, fc, fo, wind);
    renderFuel(all, w, fuelC, fuelO);
    renderSun(all, fc, fo, w);
    renderProfile(all, base);
    renderWarnings(all, fc, fo, fuelC, fuelO, wind, profile, base);
    renderOptimum(all, w, profile, base);
    renderRange(w, wind, profile, base);
    // Welche Kacheln es gibt, hängt von der Route ab
    $('#btn-fold').textContent = document.querySelector('#body > details:not([hidden]):not([open])') ? 'Alle aufklappen' : 'Alle zuklappen';
  }

  // Wie weit man vom Startplatz mit dem Tank ohne die Reserve kommt
  function renderRange(w, wind, profile, base) {
    const start = route.start, box = $('#range-box');
    if (!start) rangeOn = false;
    $('#btn-range').disabled = !start;
    $('#btn-range').setAttribute('aria-pressed', rangeOn);
    box.hidden = !rangeOn;
    rangeLayer.clearLayers();
    rangeArea = [];
    if (!rangeOn) { showRangeInfo(false); return; }
    document.querySelectorAll('#range-mode button').forEach(b => b.setAttribute('aria-pressed', (b.dataset.mode === 'back') === rangeBack));
    const rows = [], text = $('#range-text'), note = $('#range-note');
    const missing = !w ? 'Lege in den Einstellungen einen Motorschirm an.'
      : !(w.tank > 0) ? 'Trage beim Motorschirm das Tankvolumen ein.'
        : !nilWind && !wind ? (wxState === 'loading' || wxState === 'idle' || groundState === 'loading' ? 'Winddaten werden geladen …' : 'Keine Winddaten für diese Zeit. Mit „Nullwind“ siehst du die Reichweite ohne Wind.')
          : '';
    if (!missing) {
      // Langsam breit und hellblau, schnell schmal, dunkel und gestrichelt darüber:
      // so bleiben beide erkennbar, auch wenn sie fast aufeinander liegen
      const line = (latlngs, dash) => {
        // weiße Unterlage, damit die Linie auch auf dem Satellitenbild zu sehen ist
        if (!dash) L.polygon(latlngs, { interactive: false, color: '#fff', weight: 10, opacity: .85, fill: false }).addTo(rangeLayer);
        L.polygon(latlngs, dash ? { interactive: false, color: '#10263a', weight: 2.5, dashArray: dash, fill: false }
          : { interactive: false, color: '#2f9fe0', weight: 7, fillOpacity: .07 }).addTo(rangeLayer);
      };
      for (const [label, speed, burn, dash] of [['Trimmer langsam', w.closed, w.burn, null], ['Trimmer schnell', w.open, w.burnOpen || w.burn, '7 9']]) {
        const hours = w.tank / burn - reserveMin / 60;
        const r = Logic.range(speed, nilWind ? null : wind, hours, rangeBack);
        let value;
        if (!r) value = 'Tank reicht nur für die Reserve';
        else if (!r.max) value = 'Wind zu stark für den Rückweg';
        else {
          const east = 111.32 * Math.cos(start.lat * Math.PI / 180);
          const latlngs = r.points.map(([x, y]) => [start.lat + y / 111.32, start.lon + x / east]);
          line(latlngs, dash);
          rangeArea.push(...latlngs);
          const a = Math.round(r.min), b = Math.round(r.max);
          value = !r.around ? `bis ${b} km, nur mit dem Wind` : a === b ? `${b} km` : `${a}–${b} km`;
        }
        rows.push(el('div', {}, el('i', { class: dash ? 'dash' : '' }), el('span', {}, label), el('b', {}, value)));
      }
    }
    text.replaceChildren(...(missing ? [el('div', {}, missing)] : rows));
    const even = rangeBack && !nilWind && wind?.speed > 0 && rangeArea.length ? 'Rücken- und Gegenwind gleichen sich teilweise aus, deshalb liegt der Start in der Mitte. ' : '';
    // Am Handy steht nur „Schätzung“ im Feld, die Erklärung kommt auf Antippen
    $('#range-info').hidden = !!missing;
    $('#range-warn').textContent = missing ? '' : nilWind ? 'Ohne Wind gerechnet (Nullwind).' : Logic.windUnsure(profile, base + height) ? 'Wind in dieser Höhe unsicher.' : '';
    note.textContent = missing ? '' : even + (nilWind ? '' : `Schätzung mit einem Wind für das ganze Gebiet: ${fmtHeight(base + height)} AMSL zur Abflugzeit. `)
      + 'Reserve abgezogen, geplante Route nicht. Ohne Gelände und Lufträume.';
  }

  function showRangeInfo(open) {
    $('#range-box').classList.toggle('info', open);
    $('#range-info').setAttribute('aria-expanded', open);
  }

  function renderWind(all, wind, profile) {
    const box = $('#wind-now');
    box.replaceChildren();
    const retry = () => el('button', { class: 'btn small', onclick: () => { wxKey = ''; startKey = ''; loadEnvironment(); render(); } }, 'Erneut versuchen');
    const plain = text => box.append(el('div', { class: 'sub' }, text)), warn = (...content) => box.append(el('div', { class: 'note warn' }, ...content));
    if (!all.length) { plain('Setze zuerst einen Startplatz.'); return; }
    if (wxState === 'loading' || wxState === 'idle') plain('Winddaten werden geladen …');
    else if (wxState === 'error') warn(`Keine Winddaten: ${wxError} Die Zeiten gelten ohne Wind.`, retry());
    else if (!profile) warn(`${Data.MODELS[model].name} hat für diesen Zeitpunkt keine Vorhersage. Die Zeiten gelten ohne Wind.`);
    else if (wind) {
      box.append(el('b', {}, `Wind in ${fmtHeight(height)}: ${fmtSpeed(wind.speed)} aus ${dirName(wind.dir)} (${Math.round(wind.dir)}°) `), arrow(wind.dir));
    } else if (groundState === 'loading') plain('Gelände wird geladen …');
    else warn('Ohne Höhe des Startplatzes gibt es keinen Wind für deine Flughöhe. Die Zeiten gelten ohne Wind.');
    const ground = startSurface(profile);
    if (ground && ground.wind) box.append(el('div', { class: 'sub' }, `Boden ${ground.atStart ? 'am Startplatz' : 'im Routengebiet'}: ${fmtSpeed(ground.wind.speed)} aus ${dirName(ground.wind.dir)}` + (ground.gust != null ? `, Böen ${fmtSpeed(ground.gust)}` : '')));
    if (profile) box.append(el('div', { class: 'sub' }, `${Data.MODELS[model].name} über `, el('a', { href: 'https://open-meteo.com/', target: '_blank', rel: 'noopener' }, 'Open-Meteo'), ' zur Abflugzeit. Höhenwind für die Mitte des Routengebiets.'));
  }

  // Bodenwind am Startplatz; fehlt er, ersatzweise der aus der Mitte des Routengebiets
  function startSurface(profile) {
    const s = startWx && Logic.surfaceAt(startWx, departure());
    if (s) return { ...s, atStart: true };
    return profile && profile.surface ? { wind: Logic.fromVec(profile.surface), gust: profile.gust, atStart: false } : null;
  }

  const clock = ms => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  const sunAtStart = () => {
    const noon = new Date(Number($('#day').value));
    noon.setHours(12);
    return Logic.sunTimes(noon.getTime(), route.start.lat, route.start.lon);
  };
  // Spätestes Ende des Flugs: mit Trimmer langsam, sonst was sich rechnen lässt
  function landing(all, fc, fo, w) {
    const h = fc && fc.hours != null ? fc.hours : fo && fo.hours != null ? fo.hours : all.length > 1 && w ? Logic.flight(all, w.closed, null).hours : 0;
    return departure() + (h || 0) * 3600e3;
  }

  function renderSun(all, fc, fo, w) {
    const line = $('#sun');
    const s = route.start && sunAtStart();
    line.textContent = s && s.rise != null
      ? `Sonne am Startplatz: Aufgang ${clock(s.rise)}, Untergang ${clock(s.set)}` + (all.length > 1 && w ? `. Landung etwa ${clock(landing(all, fc, fo, w))}.` : '.') : '';
  }

  // ---------- Höhenprofil ----------
  const spot = L.layerGroup().addTo(map); // Stelle auf der Karte, die im Profil gewählt ist
  const svg = (tag, attrs, text) => {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text != null) n.textContent = text;
    return n;
  };
  let profileAt = null; // gewählte Stelle in Metern ab Start

  function renderProfile(all, base) {
    const card = $('#profile-view'), box = $('#profile-chart');
    card.hidden = !(terrain && base != null && all.length > 1);
    spot.clearLayers();
    if (card.hidden) { box.replaceChildren(); return; }
    const W = Math.max(240, box.clientWidth), H = 160, left = 38, right = 6, top = 8, bottom = 20;
    const alt = base + height, total = terrain[terrain.length - 1].at || 1;
    const pts2 = Logic.peaks(terrain, Math.round(W - left - right));
    const lowest = pts2.reduce((m, p) => Math.min(m, p.elev), alt), highest = pts2.reduce((m, p) => Math.max(m, p.elev), alt);
    // Achse in der gewählten Einheit, damit die Zahlen rund sind
    const f = heightFactor();
    const step = [50, 100, 200, 500, 1000, 2000].find(s => (highest - lowest) * f / s <= 4) || 5000;
    const y0 = Math.floor(lowest * f / step) * step, y1 = Math.ceil((highest * f + step / 4) / step) * step;
    const x = at => left + at / total * (W - left - right);
    const yAt = v => top + (y1 - v) / (y1 - y0) * (H - top - bottom), y = m => yAt(m * f);
    const g = svg('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': `Höhenprofil: Flughöhe ${fmtHeight(alt)} AMSL über dem Gelände entlang der Route` });
    for (let m = y0; m <= y1; m += step) {
      g.append(svg('line', { x1: left, x2: W - right, y1: yAt(m), y2: yAt(m), class: 'grid' }), svg('text', { x: left - 5, y: yAt(m) + 4, 'text-anchor': 'end' }, m));
    }
    const line = pts2.map(p => `${x(p.at).toFixed(1)},${y(p.elev).toFixed(1)}`).join(' L');
    const area = `M${left},${yAt(y0)} L${line} L${W - right},${yAt(y0)} Z`;
    g.append(svg('path', { d: area, class: 'ground' }));
    // Gelände oberhalb der Flughöhe rot
    const clip = svg('clipPath', { id: 'above' });
    clip.append(svg('rect', { x: 0, y: 0, width: W, height: Math.max(0, y(alt)) }));
    g.append(clip, svg('path', { d: area, class: 'conflict', 'clip-path': 'url(#above)' }), svg('path', { d: 'M' + line, class: 'edge' }));
    // Wendepunkte
    let at = 0, lastLabel = -99;
    Logic.legs(all).forEach((l, i, ls) => {
      at += l.dist;
      if (i === ls.length - 1) return;
      const px = x(Math.min(at, total));
      g.append(svg('line', { x1: px, x2: px, y1: top, y2: H - bottom, class: 'turn' }));
      if (px - lastLabel > 16 && px > left + 24 && px < W - right - 40) { g.append(svg('text', { x: px, y: H - 5, 'text-anchor': 'middle' }, i + 1)); lastLabel = px; }
    });
    g.append(svg('text', { x: left, y: H - 5 }, 'Start'), svg('text', { x: W - right, y: H - 5, 'text-anchor': 'end' }, km(total)));
    g.append(svg('line', { x1: left, x2: W - right, y1: y(alt), y2: y(alt), class: 'flight' }));
    const cursor = svg('line', { y1: top, y2: H - bottom, class: 'cursor', visibility: 'hidden' });
    const dot = svg('circle', { r: 4, class: 'dot', visibility: 'hidden' });
    g.append(cursor, dot);
    box.replaceChildren(g);

    const out = $('#profile-read');
    const pick = d => {
      // nächster Punkt aus der verdichteten Kurve
      const p = d == null ? null : pts2.reduce((a, b) => Math.abs(b.at - d) < Math.abs(a.at - d) ? b : a);
      spot.clearLayers();
      cursor.setAttribute('visibility', p ? 'visible' : 'hidden');
      dot.setAttribute('visibility', p ? 'visible' : 'hidden');
      if (!p) { out.textContent = `Flughöhe ${fmtHeight(alt)} AMSL. Zum Ablesen ins Diagramm tippen.`; return; }
      cursor.setAttribute('x1', x(p.at)); cursor.setAttribute('x2', x(p.at));
      dot.setAttribute('cx', x(p.at)); dot.setAttribute('cy', y(p.elev));
      const gap = Math.round(alt - p.elev);
      out.textContent = `Bei ${km(p.at)}: Gelände ${fmtHeight(p.elev)}, ` + (gap > 0 ? `${fmtHeight(gap)} über Grund.` : gap ? `${fmtHeight(-gap)} über deiner Flughöhe.` : 'genau auf deiner Flughöhe.');
      L.circleMarker([p.lat, p.lon], { radius: 7, weight: 3, color: '#10212e', fillColor: '#fff', fillOpacity: 1, interactive: false }).addTo(spot);
    };
    const move = e => {
      const r = g.getBoundingClientRect();
      profileAt = Math.min(total, Math.max(0, ((e.clientX - r.left) * W / r.width - left) / (W - left - right) * total));
      pick(profileAt);
    };
    g.addEventListener('pointerdown', move);
    g.addEventListener('pointermove', move);
    g.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') { profileAt = null; pick(null); } });
    pick(profileAt != null && profileAt <= total ? profileAt : null);
  }
  // Breite kann sich ändern (Drehen, Fenstergröße)
  new ResizeObserver(() => { if (!$('#profile-view').hidden && $('#profile-chart svg') && Math.abs($('#profile-chart').clientWidth - $('#profile-chart svg').width.baseVal.value) > 2) render(); }).observe($('#profile-chart'));

  function renderLegs(all, fc, fo, wind) {
    $('#legs').hidden = !(fc && fo);
    if ($('#legs').hidden) return;
    const label = i => i === 0 ? 'S' : route.closed && i === all.length - 1 ? 'S' : String(i);
    const rows = fc.parts.map((l, i) => {
      const t = speedNum(Logic.tailwind(l.course, wind));
      const time = x => x.gs == null ? el('span', { class: 'tag c2' }, 'zu stark') : dur(l.dist / 1000 / x.gs);
      return el('tr', {},
        el('td', {}, `${label(i)} → ${label(i + 1)}`), el('td', {}, km(l.dist)), el('td', {}, Math.round(l.course) % 360 + '°'),
        el('td', {}, !wind ? '–' : t === 0 ? '0' : el('span', { class: 'tag c' + (t > 0 ? 0 : 2) }, (t > 0 ? '+' : '−') + Math.abs(t))),
        el('td', {}, time(l)), el('td', {}, time(fo.parts[i])));
    });
    $('#leg-table').replaceChildren(el('table', {},
      el('tr', {}, ['Abschnitt', 'Länge', 'Kurs', 'Wind', 'Langsam', 'Schnell'].map(t => el('th', {}, t))), rows),
      el('p', { class: 'sub' }, nilWind ? 'Nullwind: Zeiten aus Länge und Eigengeschwindigkeit.' : `Wind: + Rückenwind, − Gegenwind in ${speedUnit()}. Seitenwind ist in der Zeit mit eingerechnet.`
        + ([...fc.parts, ...fo.parts].some(x => x.gs == null) ? ' „zu stark“: Gegen diesen Wind kommst du auf dem Abschnitt nicht an.' : '')));
  }

  // Zeiten ohne Wind und Benzin, je Trimmerstellung eine Spalte
  function renderFuel(all, w, c, o) {
    const box = $('#fuel-detail'), rows = [];
    const row = (label, ...values) => rows.push(el('tr', {}, el('td', {}, label), values.map(v => el('td', {}, v))));
    if (all.length > 1 && w) {
      const liters = key => [c, o].map(f => f ? `${num(f[key])} L` : '–');
      if (!nilWind) row('Flugzeit ohne Wind', dur(Logic.flight(all, w.closed, null).hours), dur(Logic.flight(all, w.open, null).hours));
      if (c || o) {
        row('Verbrauch', ...liters('used'));
        row('Reserve', ...liters('reserve'));
        row('Zusammen', ...liters('need'));
        rows[rows.length - 1].className = 'sum';
        if (c && c.tank && o) row(`Tank ${num(c.tank)} L reicht`, dur(c.endurance), dur(o.endurance));
      }
    }
    box.replaceChildren(...(rows.length ? [el('table', {}, el('tr', {}, el('th', {}, ''), el('th', {}, 'Trimmer langsam'), el('th', {}, 'Trimmer schnell')), rows)] : []));
  }

  let warned = [];
  function renderWarnings(all, fc, fo, fuelC, fuelO, wind, profile, base) {
    const list = [];
    let count = 0; // nur echte Warnungen, keine Hinweise zum Stand der Prüfung
    warned = []; // ihre Texte, für die geteilte Nachricht
    const note = (cls, ...content) => list.push(el('div', { class: 'note ' + cls }, ...content));
    const add = (cls, text) => { count++; warned.push(text); note(cls, text); };
    const w = wing();
    if (!w) note('warn', 'Lege in den Einstellungen einen Motorschirm an.');
    if (fc && fc.hours == null) add('bad', fo && fo.hours != null ? 'Mit Trimmer langsam ist die Route bei diesem Wind nicht fliegbar.' : 'Der Wind ist zu stark: Die Route ist so nicht fliegbar.');
    for (const [f, label] of [[fuelC, 'Trimmer langsam'], [fuelO, 'Trimmer schnell']]) {
      if (!f || !f.tank) continue;
      if (f.state === 'empty') add('bad', `Benzin reicht nicht (${label}): ${num(f.used)} L Verbrauch, Tank ${num(f.tank)} L.`);
      else if (f.state === 'reserve') add('warn', `Reserve wird angegriffen (${label}): Nach der Landung bleiben ${num(f.left)} L.`);
    }
    if (groundState === 'error') {
      note('bad', useTerrain ? 'Geländehöhe nicht verfügbar: Der Abstand zum Boden ist nicht geprüft. ' : 'Höhe des Startplatzes nicht verfügbar. ',
        el('button', { class: 'btn small', onclick: () => { loadEnvironment(); render(); } }, 'Erneut versuchen'));
    } else if (groundState === 'loading' && useTerrain) note('warn', 'Gelände wird geprüft …');
    // Kleinster Abstand zum Gelände als reine Zahl; gewarnt wird erst ab Bodenhöhe
    let clearance = '';
    if (terrain && base != null) {
      const worst = terrain.reduce((a, b) => b.elev > a.elev ? b : a);
      const gap = Math.round(base + height - worst.elev), where = all.length > 1 ? ` bei ${km(worst.at)}` : '';
      if (gap <= 0) add('bad', `Das Gelände erreicht deine Flughöhe: ${fmtHeight(worst.elev)} AMSL${where}.`);
      else clearance = `Kleinster Abstand zum Gelände: ${fmtHeight(gap)}${where} (Gelände ${fmtHeight(worst.elev)} AMSL).`;
    }
    $('#clearance').textContent = !useTerrain && route.start ? 'Gelände entlang der Route nicht geprüft (in den Einstellungen ausgeschaltet).' : glue(clearance);
    if (profile && base != null && Logic.windUnsure(profile, base + height)) add('warn', `Wind in dieser Höhe unsicher: Die Mitte des Routengebiets liegt höher als deine Flughöhe (${fmtHeight(base + height)} AMSL).`);
    if (route.start && !nilWind) {
      const s = sunAtStart(), dep = departure(), end = landing(all, fc, fo, w);
      if (s.dawn != null && (dep < s.dawn || end > s.dusk)) add('bad', `Nacht: ${dep < s.dawn ? 'Abflug vor der Morgendämmerung' : `Landung etwa ${clock(end)}, nach der Abenddämmerung (${clock(s.dusk)})`}.`);
      else if (s.rise != null && (dep < s.rise || end > s.set)) add('warn', dep < s.rise ? `Abflug vor Sonnenaufgang (${clock(s.rise)}).` : `Landung etwa ${clock(end)}, nach Sonnenuntergang (${clock(s.set)}).`);
    }
    if (!nilWind) weatherWarnings(add, wind, profile, base);
    const badge = $('#warn-count');
    badge.hidden = !count;
    // Die Farbe der Anzahl richtet sich nach der schwersten Meldung
    badge.className = 'tag ' + (list.some(n => n.classList.contains('bad')) ? 'c2' : 'c1');
    badge.textContent = count;
    $('#warn-info').textContent = '';
    if (!route.start) { $('#warnings').replaceChildren(...list); $('#warn-box').hidden = !list.length; return; }
    const open = unchecked(all, w, wind, profile, base);
    // „Keine Warnungen“ in Grün nur, wenn wirklich alles geprüft wurde
    if (!count) list.push(open.length ? el('p', { class: 'sub' }, 'Keine Warnungen bei dem, was geprüft wurde.')
      : el('div', { class: 'note c0' }, 'Keine Warnungen nach deinen Warngrenzen.'));
    if (open.length) list.push(el('p', { class: 'sub' }, `Nicht geprüft: ${open.join('; ')}.`));
    $('#warnings').replaceChildren(...list);
    $('#warn-box').hidden = false;
    $('#warn-info').textContent = count ? '' : open.length ? 'Nicht alles geprüft' : 'Keine Warnungen';
  }

  // Was die Warnungen gerade nicht abdecken, jeweils mit dem Grund
  function unchecked(all, w, wind, profile, base) {
    const open = [];
    if (all.length < 2) open.push('Flugzeit und Benzin (noch keine Wegpunkte)');
    else if (!w) open.push('Flugzeit und Benzin (kein Motorschirm)');
    else if (!w.tank) open.push('Benzinvorrat (kein Tankinhalt eingetragen)');
    if (nilWind) open.push('Wind, Böen, Scherwind, Thermik und Tageslicht (Nullwind)');
    else if (!profile) open.push(`Wind, Böen, Scherwind und Thermik (${wxState === 'loading' || wxState === 'idle' ? 'Wetter lädt' : 'keine Wetterdaten'})`);
    else {
      const g = startSurface(profile), missing = [];
      if (!g || !g.wind) missing.push('Bodenwind');
      if (!g || g.gust == null) missing.push('Böen');
      if (!wind) missing.push('Höhenwind');
      if (!(wx.thermal && Logic.thermalAt(wx.thermal, departure()))) missing.push('Thermik');
      if (missing.length) open.push(`${missing.join(', ')} (keine Daten)`);
    }
    if (!useTerrain) open.push('Gelände entlang der Route (in den Einstellungen ausgeschaltet)');
    else if (!terrain || base == null) open.push(`Gelände (${groundState === 'loading' ? 'lädt' : 'nicht verfügbar'})`);
    return open;
  }

  // Wind, Böen, Scherung und Thermik gegen die eigenen Grenzen (Einstellungen), alles zur Abflugzeit
  function weatherWarnings(add, wind, profile, base) {
    const w = wing(), own = w ? w.limits : Logic.LIMITS;
    const check = (v, key, text) => {
      // verglichen wird so, wie die Werte angezeigt werden
      const bounds = own[key].map(oneDigit);
      const level = Logic.windLevel(speedNum(v), bounds);
      if (level) add(level === 2 ? 'bad' : 'warn', `${text} (deine Grenze: ${bounds[level - 1].toLocaleString('de-DE')} ${speedUnit()}).`);
    };
    const g = startSurface(profile);
    if (g) {
      const where = g.atStart ? 'am Startplatz' : 'am Boden';
      if (g.wind) check(g.wind.speed, 'ground', `Bodenwind ${where} ${fmtSpeed(g.wind.speed)}`);
      if (g.gust != null) check(g.gust, 'gust', `Böen ${where} bis ${fmtSpeed(g.gust)}`);
      if (g.gust != null && g.wind) check(g.gust - g.wind.speed, 'spread', `Böig ${where}: Böen ${fmtSpeed(g.gust - g.wind.speed)} über dem Wind`);
      if (g.atStart && profile && profile.gust != null && profile.gust > (g.gust || 0) + 5) check(profile.gust, 'gust', `Böen im Routengebiet bis ${fmtSpeed(profile.gust)}`);
    }
    if (wind && base != null) {
      const top = Logic.maxWind(profile, base, base + height);
      check(top.speed, 'alt', `Höhenwind bis ${fmtHeight(base + height)} AMSL: ${fmtSpeed(top.speed)}`);
    }
    const sh = profile && Logic.shear(profile, limits);
    if (sh) add('warn', sh.from != null ? `Scherwind: Der Wind dreht bis ${fmtHeight(sh.z)} über Grund von ${dirName(sh.from)} auf ${dirName(sh.to)}.`
      : `Scherwind: am Boden ${fmtSpeed(sh.ground)}, in ${fmtHeight(sh.z)} über Grund schon ${fmtSpeed(sh.speed)}.`);
    const thermal = wx && wx.thermal ? Logic.thermalAt(wx.thermal, departure()) : null;
    const level = thermal ? Logic.thermLevel(thermal.w, limits.therm) : 0;
    if (level) add(level === 2 ? 'bad' : 'warn', `Thermik etwa ${num(thermal.w)} m/s (deine Grenze: ${num(limits.therm[level - 1])} m/s).`);
  }

  const CALM = ['ruhig', 'mäßig', 'unruhig'];
  const calmTag = c => el('span', { class: 'tag c' + c }, CALM[c]);

  function setHeight(h) {
    height = Math.min(1000, Math.max(100, h));
    store.set('height', height);
    render();
  }

  // Hinweis bei Höhen nah am Gelände; „erreicht“ wie in der Geländewarnung
  const terrainTag = (x, top) => {
    if (!x.low) return null;
    const hit = Math.round(x.amsl - top) <= 0;
    return el('small', {}, el('span', { class: 'tag ' + (hit ? 'c2' : 'c1') }, hit ? 'Gelände erreicht' : 'nah am Gelände'));
  };

  function renderOptimum(all, w, profile, base) {
    const box = $('#optimum'), table = $('#height-table');
    box.replaceChildren();
    table.replaceChildren();
    $('#heights').hidden = !(profile && base != null && w);
    $('#suggest').hidden = $('#heights').hidden;
    if ($('#heights').hidden) return;
    const thermal = wx.thermal ? Logic.thermalAt(wx.thermal, departure()) : null;
    // Vorschläge nur mit geprüftem Gelände und nur mit genug Abstand zum höchsten Punkt
    // Ohne Geländedaten (abgeschaltet) zählt nur der Startplatz
    const top = !useTerrain ? base : terrain ? terrain.reduce((m, p) => Math.max(m, p.elev), base) : null;
    const floor = top != null ? top + SUGGEST : undefined;
    const r = Logic.compareHeights({ pts: all, profile, startElev: base, airspeed: w.closed, thermal, therm: limits.therm, floor });
    const has = all.length > 1;
    const card = (title, row, info) => el('div', { class: 'card opt' },
      el('div', {}, el('small', {}, title), el('b', {}, `${fmtHeight(row.amsl)} AMSL`), el('small', {}, `${fmtHeight(row.agl)} über Start, ${info}`)),
      el('button', { class: 'btn small', disabled: row.agl === height, onclick: () => setHeight(row.agl) }, row.agl === height ? 'Gewählt' : 'Übernehmen'));
    const windText = x => `Wind ${fmtSpeed(x.wind.speed)} ${dirName(x.wind.dir)}`;
    if (top == null) box.append(el('p', { class: 'note warn' }, 'Keine Höhenvorschläge, solange das Gelände nicht geprüft ist.'));
    else if (r.rows.every(x => x.low)) box.append(el('p', { class: 'note bad' }, `Bis ${fmtHeight(1000)} über Start gibt es keine Höhe mit ${fmtHeight(SUGGEST)} Abstand zum Gelände (höchster Punkt ${fmtHeight(top)} AMSL). Deshalb kein Vorschlag.`));
    else if (has ? !r.fastest : thermal && !r.calmest && !r.noCalm) box.append(el('p', { class: 'note warn' }, has ? 'Kein Höhenvorschlag: Mit Trimmer langsam ist die Route in keiner dieser Höhen fliegbar, oder der Wind dort ist unsicher.' : 'Keine Höhe lässt sich vorschlagen: Der Wind dort ist unsicher.'));
    // Ohne Thermikdaten wäre jedes "ruhig" geraten
    if (!thermal) box.append(el('p', { class: 'note warn' }, 'Thermik nicht verfügbar: kein Vorschlag „Ruhigste Luft“. ',
      el('button', { class: 'btn small', onclick: () => { loadEnvironment(); render(); } }, 'Erneut versuchen')));
    if (top != null && thermal && r.noCalm) box.append(el('p', { class: 'note warn' }, r.noCalm === 'wind'
      ? 'Kein Vorschlag „Ruhigste Luft“: Auch in der besten Höhe ist der Wind so stark wie Trimmer langsam oder stärker.'
      : 'Kein Vorschlag „Ruhigste Luft“: Auch die beste Höhe wäre noch unruhig.'));
    if (top != null && has && r.fastest) box.append(card('Kürzeste Flugzeit (Trimmer langsam)', r.fastest, `${dur(r.fastest.hours)}, ${windText(r.fastest)}`));
    if (top != null && thermal && r.calmest) box.append(card('Ruhigste Luft (Beta, Schätzung)', r.calmest, `${CALM[r.calmest.calm]}, ${windText(r.calmest)}` + (has ? `, ${dur(r.calmest.hours)}` : '')));
    box.append(el('p', { class: 'sub' },
      thermal && thermal.w > 0.5 ? `Thermik bis etwa ${fmtHeight(thermal.top)} AMSL (GFS). ` : '',
      top == null ? '' : useTerrain ? `Vorschläge ab ${Math.ceil(floor * heightFactor())} ${heightUnit()} AMSL (${fmtHeight(SUGGEST)} über dem höchsten Gelände der Route). `
        : `Vorschläge ab ${fmtHeight(SUGGEST)} über dem Startplatz. Das Gelände entlang der Route ist nicht berücksichtigt. `,
      '„Ruhig“ ist eine Faustformel aus Windstärke, Windscherung, Bodenböen und Thermik.'));

    table.append(el('table', {},
      el('tr', {}, ['Über Start', 'AMSL', 'Wind', has ? 'Dauer' : null, 'Luft'].filter(Boolean).map(t => el('th', {}, t))),
      r.rows.slice().reverse().map(x => el('tr', { 'data-h': String(x.agl), class: [x.agl === height && 'sel', (x.low || x.unsure) && 'low'].filter(Boolean).join(' ') || null, tabindex: '0', onclick: () => setHeight(x.agl), onkeydown: e => { if (e.key === 'Enter') setHeight(x.agl); } },
        el('td', {}, fmtHeight(x.agl), terrainTag(x, top)), el('td', {}, fmtHeight(x.amsl)),
        el('td', {}, `${speedNum(x.wind.speed)} ${dirName(x.wind.dir)} `, arrow(x.wind.dir)),
        has ? el('td', {}, dur(x.hours)) : null,
        el('td', {}, x.unsure ? el('span', { class: 'tag c1' }, 'unsicher') : !thermal && x.calm === 0 ? '–' : calmTag(x.calm))))),
      el('p', { class: 'sub' }, '„Ruhig“, „mäßig“ und „unruhig“ sind eine Schätzung aus Windstärke, Windänderung mit der Höhe, Böen am Boden und Thermik.'
        + (r.rows.some(x => x.low) ? ` „Nah am Gelände“: weniger als ${fmtHeight(SUGGEST)} über ${useTerrain ? 'dem höchsten Gelände der Route' : 'dem Startplatz'}. „Gelände erreicht“: Das Gelände reicht bis in diese Höhe. Beide Höhen schlägt die App nicht vor.` : '')));
  }

  function fillWings() {
    const s = $('#wing');
    s.replaceChildren(...wings.map(w => el('option', { value: w.id }, `${w.name} (${speedNum(w.closed)}/${fmtSpeed(w.open)})`)));
    if (wing()) s.value = wing().id;
  }

  // ---------- Suche ----------
  function placeRow(p, detail, onPick) {
    return el('button', { role: 'option', onclick: () => onPick(p) }, isFav(p) ? lineIcon(STAR, 'star') : lineIcon(PLACE), el('span', {}, p.title || p.name, el('small', {}, detail)));
  }
  const KIND = { L: 'Großer Flughafen', M: 'Mittlerer Flughafen', S: 'Kleiner Flugplatz', G: 'Graspiste', H: 'Heliport', O: 'Sonstiger Platz' };
  const fieldDetail = f => [f[0], f[7], f[6], KIND[f[4]]].filter(Boolean).join(' · ');
  function matches(text) {
    const c = Logic.parseCoords(text);
    if (c) return [{ p: { ...c, title: `${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}` }, detail: 'Koordinaten' }];
    const q = Logic.fold(text).trim();
    const fromFavs = favs.filter(f => !q || Logic.fold(f.name + ' ' + f.title).includes(q)).map(f => ({ p: f, detail: 'Favorit' }));
    const found = Logic.searchFields(fields, text, 8, types).map(f => ({ p: fieldPoint(f), detail: fieldDetail(f) })).filter(x => !fromFavs.some(y => y.p === isFav(x.p)));
    return [...fromFavs, ...found];
  }
  function showResults() {
    const text = $('#q').value, box = $('#results');
    const list = matches(text);
    box.replaceChildren(...list.map(x => placeRow(x.p, x.detail, p => {
      box.hidden = true;
      $('#q').value = '';
      $('#q').blur();
      setSheet(false);
      centerOn(p, Math.max(map.getZoom(), 12));
      showPlace(p, false);
    })));
    if (!list.length && text.trim().length > 1) box.append(el('div', { class: 'item' }, fields.length ? 'Kein Platz gefunden' : 'Flugplatzliste wird geladen …'));
    box.hidden = !box.children.length;
  }

  // ---------- Dialoge ----------
  const dlg = $('#dlg');
  function openDialog(title, ...content) {
    dlg.classList.remove('page');
    $('#dlg-back').hidden = true;
    $('#dlg-title').textContent = title;
    $('#dlg-body').replaceChildren(...content.flat().filter(Boolean));
    if (!dlg.open) dlg.showModal();
  }
  const closeDialog = () => dlg.close();

  // Texte hinter den Links unten in den Einstellungen (Vorlagen in index.html)
  const INFO_PAGES = [['info-safe', 'Ist die App sicher?'], ['info-privacy', 'Datenschutz'], ['info-sources', 'Quellen und Lizenzen'], ['info-new', 'Was ist neu?']];
  function textPage(id, title) {
    openDialog(title, el('div', { class: 'card info' }, $('#' + id).content.cloneNode(true)));
    $('#dlg-back').hidden = false;
    dlg.classList.add('page');
    $('#dlg-body').scrollTop = 0;
  }

  function infoDialog() {
    const page = $('#info-page').content.cloneNode(true);
    for (const box of page.querySelectorAll('details')) {
      const head = box.querySelector('summary');
      head.replaceChildren(tileIcon(box.dataset.icon), el('span', {}, head.textContent));
    }
    openDialog('Über die App', page, el('p', { class: 'sub' }, `PPG Flugplaner, Version ${VERSION}`));
    dlg.classList.add('page');
    $('#dlg-body').scrollTop = 0;
  }

  function nameDialog(value, done) {
    const input = el('input', { class: 'text', value, maxlength: '40', 'aria-label': 'Name' });
    openDialog('Name', el('form', { onsubmit: e => { e.preventDefault(); const n = input.value.trim(); if (!n) return; closeDialog(); done(n); } },
      input, el('div', { class: 'buttons' }, el('button', { class: 'btn primary', type: 'submit' }, 'Speichern'))));
    input.focus();
  }

  const field = (label, attrs) => {
    const input = el('input', attrs);
    return [el('label', { class: 'field' }, label, input), input];
  };

  function wingForm(w) {
    const isNew = !w;
    w = w || { id: uid(), name: '', closed: 40, open: 50, burn: 4, burnOpen: 5, tank: 11.5, limits: windLimits(Logic.LIMITS) };
    const dec = v => v == null ? '' : String(v);
    // Beschriftung immer in zwei Zeilen, damit die Felder nebeneinander auf gleicher Höhe stehen
    const n = (label, value, required) => field(Array.isArray(label) ? el('span', {}, label[0], el('br'), label[1]) : label, { type: 'number', step: 'any', min: '0.1', inputmode: 'decimal', value: dec(value), required });
    const [ln, name] = field('Name', { class: 'text', value: w.name, required: true, maxlength: '40' });
    const [lc, closed] = n(['Trimmer langsam', 'in ' + speedUnit()], speedText(w.closed), true);
    const [lo, open] = n(['Trimmer schnell', 'in ' + speedUnit()], speedText(w.open), true);
    const [lb, burn] = n(['Trimmer langsam', 'in Liter pro Stunde'], w.burn, true);
    const [lbo, burnOpen] = n(['Trimmer schnell', 'in Liter pro Stunde'], w.burnOpen, false);
    const [lt, tank] = n('Tankvolumen in Liter', w.tank, true);
    const check = () => open.setCustomValidity(+open.value < +closed.value ? 'Trimmer schnell darf nicht langsamer sein als Trimmer langsam.' : '');
    closed.addEventListener('input', check);
    open.addEventListener('input', check);
    check();
    const bounds = WIND_LIMITS.map(([key, label]) => ({ key, label, inputs: ['grün bis', 'gelb bis'].map((head, i) =>
      el('input', { class: 'text', type: 'number', min: '0.1', step: 'any', inputmode: 'decimal', value: speedText(w.limits[key][i]), required: true, 'aria-label': `${label}: ${head}` })) }));
    for (const { inputs: [green, yellow] } of bounds) {
      const order = () => yellow.setCustomValidity(+yellow.value < +green.value ? '„gelb bis“ darf nicht kleiner sein als „grün bis“.' : '');
      green.addEventListener('input', order);
      yellow.addEventListener('input', order);
      order();
    }
    // exakter Wert hinter jedem Feld, in km/h
    const exact = Object.fromEntries(bounds.map(b => [b.key, w.limits[b.key].slice()]));
    const standard = () => bounds.forEach(b => b.inputs.forEach((x, i) => { exact[b.key][i] = Logic.LIMITS[b.key][i]; x.value = speedText(exact[b.key][i]); x.setCustomValidity(''); }));
    openDialog(isNew ? 'Neuer Motorschirm' : 'Motorschirm',
      el('form', {
        onsubmit: e => {
          e.preventDefault();
          Object.assign(w, { name: name.value.trim() || 'Schirm', closed: speedValue(closed.value, w.closed), open: speedValue(open.value, w.open), burn: +burn.value, burnOpen: burnOpen.value ? +burnOpen.value : null, tank: +tank.value,
            limits: Object.fromEntries(bounds.map(b => [b.key, b.inputs.map((x, i) => speedValue(x.value, exact[b.key][i]))])) });
          if (isNew) { wings.push(w); wingId = w.id; store.set('wingId', wingId); }
          saveWings();
          settings();
        }
      }, ln, el('h3', {}, 'Geschwindigkeit'), el('div', { class: 'two' }, lc, lo),
        el('h3', {}, 'Benzin'), el('div', { class: 'two' }, lb, lbo),
        el('p', { class: 'sub', style: 'margin:0 0 10px' }, 'Bleibt der Verbrauch für Trimmer schnell leer, gilt der für langsam.'),
        el('div', { class: 'two' }, lt),
        el('h3', {}, 'Windgrenzen'),
        el('p', { class: 'sub', style: 'margin:0' }, 'Gelbe und rote Hinweise richten sich nach diesen Werten. Böigkeit ist Böen minus Wind.'),
        el('div', { class: 'limits', style: 'margin:0 0 8px' }, limitHead('Wind in ' + speedUnit(), 'grün bis', 'gelb bis'), bounds.flatMap(b => [el('span', {}, b.label), ...b.inputs])),
        el('div', { class: 'buttons' }, el('button', { class: 'btn small', type: 'button', onclick: standard }, 'Standard-Windgrenzen')),
        el('div', { class: 'buttons final' },
          el('button', { class: 'btn primary', type: 'submit' }, 'Speichern'),
          el('button', { class: 'btn', type: 'button', onclick: settings }, 'Abbrechen'),
          !isNew && wings.length > 1 && el('button', { class: 'btn danger', type: 'button', onclick: () => { wings = wings.filter(x => x !== w); wingId = wings[0].id; store.set('wingId', wingId); saveWings(); settings(); } }, 'Löschen'))));
  }
  function saveWings() {
    store.set('wings', wings);
    fillWings();
    render();
  }

  const limitHead = (a, b, c) => [el('small', { class: 'head' }, a), ...[b, c].map(t => el('small', { class: t && 'to-' + (/^grün/.test(t) ? 'g' : /^rot/.test(t) ? 'r' : 'y') }, t))];

  // Eingabefelder für die Warngrenzen, die für alle Schirme gelten; gespeichert wird nur eine sinnvolle Eingabe
  function limitFields() {
    const box = el('div', { class: 'limits' }), status = el('p', { class: 'sub', role: 'status' });
    const input = (value, label, apply, show = String, read = t => +t) => el('input', { class: 'text', type: 'number', min: '0', step: 'any', inputmode: 'decimal', value: show(value), 'aria-label': label,
      onchange: e => {
        const v = e.target.value === '' ? NaN : read(e.target.value, value);
        const next = v > 0 && apply(v);
        if (!next) {
          e.target.value = show(value);
          status.textContent = 'Nicht übernommen: Bitte eine Zahl über 0. Der rechte Wert darf nicht kleiner sein als der linke.';
          return;
        }
        value = v;
        limits = next;
        status.textContent = '';
        store.set('limits', limits);
        render();
      } });
    const pair = (key, label, heads) => [el('span', {}, label), ...[0, 1].map(i => input(limits[key][i], `${label}: ${heads[i]}`, v => {
      const values = limits[key].slice();
      values[i] = v;
      return values[0] <= values[1] && { ...limits, [key]: values };
    }))];
    const single = (key, label, ...unit) => [el('span', {}, label), input(limits[key], label, v => ({ ...limits, [key]: v }), ...unit), el('span', {})];
    box.append(
      ...limitHead('Thermik in m/s', 'gelb ab', 'rot ab'), ...pair('therm', 'Steigen', ['gelb ab', 'rot ab']),
      ...limitHead('Scherwind', 'warnen ab', ''),
      ...single('shear150', `Zunahme bis ${fmtHeight(150)}, ${speedUnit()}`, speedText, speedValue), ...single('shear300', `Zunahme bis ${fmtHeight(300)}, ${speedUnit()}`, speedText, speedValue), ...single('turn', 'Drehung, Grad'));
    return [el('p', { class: 'sub' }, 'Thermik und Scherwind gelten für alle Schirme. Die Windgrenzen stellst du je Schirm unter „Motorschirme“ → „Ändern“ ein.'), box, status,
      el('div', { class: 'buttons' }, el('button', { class: 'btn small', onclick: () => { limits = { ...Logic.LIMITS }; store.set('limits', {}); render(); settings(); } }, 'Standardwerte'))];
  }

  function settings() {
    const favList = el('div', { class: 'list' }, favs.map(f => el('div', { class: 'item' },
      el('span', {}, f.title || f.name, el('small', {}, `${f.lat.toFixed(4)}, ${f.lon.toFixed(4)}`)),
      el('button', { class: 'btn small', onclick: () => nameDialog(f.title || f.name, n => { f.name = f.title = n; store.set('favs', favs); drawFavs(); settings(); }) }, 'Name'),
      el('button', { class: 'btn small icon', 'aria-label': 'Favorit löschen', title: 'Favorit löschen', onclick: () => { removeFav(f); settings(); } }, lineIcon(TRASH)))));

    const found = el('div', { class: 'list' });
    const [ls, search] = field('Favorit per Name oder ICAO-Kennung suchen', { class: 'text', type: 'search', autocomplete: 'off' });
    search.addEventListener('input', () => {
      found.replaceChildren(...Logic.searchFields(fields, search.value, 5, types).map(f => el('div', { class: 'item' },
        el('span', {}, f[1], el('small', {}, fieldDetail(f))),
        el('button', { class: 'btn small', onclick: () => { addFav(fieldPoint(f)); settings(); } }, lineIcon(STAR, 'star'), 'Merken'))));
    });

    const [lr, reserve] = field('Benzinreserve in Minuten', { class: 'text', type: 'number', min: '0', step: '5', inputmode: 'numeric', value: String(reserveMin) });
    reserve.addEventListener('change', () => { reserveMin = Math.max(0, +reserve.value || 0); store.set('reserve', reserveMin); render(); });

    const locStatus = el('p', { class: 'sub' });
    const modelNote = el('p', { class: 'sub', style: 'margin:-4px 0 0' }, Data.MODELS[model].note);
    const modelSelect = el('select', {
      onchange: e => {
        model = e.target.value;
        store.set('model', model);
        modelNote.textContent = Data.MODELS[model].note;
        update();
      }
    }, Object.entries(Data.MODELS).map(([id, m]) => el('option', { value: id }, m.name)));
    modelSelect.value = model;
    // Abschnitte zum Auf- und Zuklappen wie in der Leiste; das Gerät merkt sich den Stand
    const folds = store.get('folds', {}), boxes = [];
    const fold = el('button', { type: 'button' });
    const anyFolded = () => boxes.some(b => !b.open);
    const labelFold = () => { fold.textContent = anyFolded() ? 'Alle aufklappen' : 'Alle zuklappen'; };
    fold.addEventListener('click', () => {
      const open = anyFolded();
      for (const b of boxes) b.open = open;
      labelFold();
    });
    // info: was gewählt ist, steht zugeklappt unter der Überschrift
    const section = (title, info, ...content) => {
      const line = el('small', { class: 'fold-info' }, info());
      const id = 'set ' + title, box = el('details', { class: 'fold' }, el('summary', {}, tileIcon(title), el('span', {}, title, line)), ...content);
      box.open = folds[id] !== false;
      box.addEventListener('toggle', () => {
        labelFold();
        line.textContent = info();
        // frisch gelesen, damit der Stand der Leiste nicht überschrieben wird
        const now = store.get('folds', {});
        now[id] = box.open;
        store.set('folds', now);
      });
      boxes.push(box);
      return box;
    };
    openDialog('Einstellungen',
      el('div', { class: 'fold-all' },
        el('button', { type: 'button', class: 'version', title: 'Geladene Version. Antippen lädt die App neu.', onclick: () => location.reload() },
          `Version ${VERSION}`, lineIcon('M20 11.5a8 8 0 1 1-2.400-5.700L20 8M20 3.500V8h-4.500')),
        fold),
      section('Favoriten', () => favs.length ? `${favs.length} gemerkt` : 'Noch keine',
        favList,
        ls, found,
        el('div', { class: 'buttons' },
          el('button', { class: 'btn', onclick: () => { closeDialog(); setSheet(false); tapHandler = p => nameDialog('', n => addFav(p, n)); render(); } }, 'Auf der Karte markieren'),
          el('button', {
            class: 'btn', onclick: () => {
              if (!navigator.geolocation) { locStatus.textContent = 'Dieses Gerät liefert keinen Standort.'; return; }
              locStatus.textContent = 'Standort wird gesucht …';
              navigator.geolocation.getCurrentPosition(
                pos => nameDialog('', n => { const p = { lat: pos.coords.latitude, lon: pos.coords.longitude }; addFav(p, n); setSheet(false); centerOn(p, 13); }),
                () => { locStatus.textContent = 'Standort nicht verfügbar. Erlaube der App den Zugriff auf den Standort.'; },
                { enableHighAccuracy: true, timeout: 20000 });
            }
          }, 'Aktuellen Standort merken')),
        locStatus),
      section('Einheiten', () => `${speedUnit()}, ${heightUnit()}`,
        el('div', { class: 'seg mode units', role: 'group', 'aria-label': 'Einheiten' }, [['metric', 'km/h, m'], ['aviation', 'kn, ft']].map(([id, label]) =>
          el('button', {
            type: 'button', 'aria-pressed': String((id === 'aviation') === aviation),
            onclick: () => { aviation = id === 'aviation'; store.set('units', id); map.closePopup(); fillWings(); render(); settings(); }
          }, label)))),
      section('Motorschirme (Schirm + Motor)', () => wings.map(w => w.name).join(', '),
        el('p', { class: 'sub', style: 'margin:0 0 8px' }, 'Lege für jede Kombination einen eigenen Eintrag an, denn Tempo und Verbrauch hängen von beidem ab.'),
        el('div', { class: 'list' }, wings.map(w => el('div', { class: 'item' },
          el('span', {}, w.name, el('small', {}, `${speedNum(w.closed)} / ${fmtSpeed(w.open)} · ${num(w.burn)}${w.burnOpen ? ' / ' + num(w.burnOpen) : ''} L/h · Tank ${num(w.tank)} L`)),
          el('button', { class: 'btn small', onclick: () => wingForm(w) }, 'Ändern')))),
        el('div', { class: 'buttons' }, el('button', { class: 'btn small', onclick: () => wingForm() }, '+ Motorschirm')),
        el('div', { class: 'two' }, lr)),
      section('Warngrenzen', () => 'Thermik und Scherwind',
        limitFields()),
      section('Wettermodell', () => Data.MODELS[model].name,
        el('label', { class: 'field' }, 'Für Wind und Böen', modelSelect),
        modelNote),
      section('Gelände', () => useTerrain ? 'Wird entlang der Route geladen' : 'Aus',
        el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: useTerrain, onchange: e => { useTerrain = e.target.checked; store.set('terrain', useTerrain); update(); } }), 'Gelände entlang der Route laden'),
        el('p', { class: 'sub' }, 'Aus: Es wird nur die Höhe des Startplatzes geladen, von Open-Meteo zusammen mit dem Wind. Höhenprofil, Geländeabstand und Geländewarnung entfallen.')),
      section('Flugplätze auf der Karte', () => `${types.length} von ${Object.keys(TYPES).length} Arten sichtbar`,
        Object.entries(TYPES).map(([k, label]) => el('label', { class: 'check' },
          el('input', { type: 'checkbox', checked: types.includes(k), onchange: e => { types = e.target.checked ? [...types, k] : types.filter(t => t !== k); store.set('types', types); drawFields(); } }), label)),
        el('p', { class: 'sub' }, 'Nicht zu jedem Platz ist der Belag bekannt. Graspisten ohne diese Angabe stehen unter „Kleine Flugplätze“.')));
    $('#dlg-body').append(el('div', { class: 'links' },
      INFO_PAGES.map(([id, title]) => el('button', { type: 'button', onclick: () => textPage(id, title) }, id === 'info-new' ? `Version ${VERSION}: ${title}` : title)),
      el('button', { type: 'button', onclick: () => location.reload() }, 'Neu laden')));
    labelFold();
    dlg.classList.add('page');
  }

  // ---------- Export ----------
  const FORMATS = [
    { ext: 'xctsk', label: 'XCTrack', type: 'application/xctsk', make: Logic.toXctsk },
    { ext: 'gpx', label: 'GPX (die meisten Navis und Apps)', type: 'application/gpx+xml', make: Logic.toGpx },
    { ext: 'kml', label: 'KML (Google Earth)', type: 'application/vnd.google-earth.kml+xml', make: Logic.toKml },
    { ext: 'cup', label: 'CUP (SeeYou, Naviter)', type: 'text/plain', make: Logic.toCup }
  ];

  function defaultName() {
    const d = new Date(departure());
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const all = pts(), base = `PPG ${route.start && route.start.name ? route.start.name + ' ' : ''}${stamp}`
      + (all.length > 1 ? ' ' + km(Logic.totalDistance(all)) : '');
    let name = base;
    for (let i = 2; routes.some(r => r.name === name); i++) name = `${base} (${i})`;
    return name;
  }

  // Vorschlag für den Dateinamen: Zeitpunkt des Exports, JJJJMMTT_HHMMSS
  function fileStamp() {
    const d = new Date();
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  }
  const exportName = () => `PPG ${route.start && route.start.name ? route.start.name + ' ' : ''}${fileStamp()}`;

  function download(file) {
    const url = URL.createObjectURL(file);
    const a = el('a', { href: url, download: file.name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function exportDialog() {
    let proposed = exportName();
    const [ln, name] = field('Name der Route', { class: 'text', value: proposed, maxlength: '60' });
    const status = el('div', { role: 'status' });
    const file = f => {
      // unveränderter Vorschlag bekommt die Uhrzeit dieses Downloads
      if (!name.value.trim() || name.value === proposed) name.value = proposed = exportName();
      const title = name.value.trim();
      const safe = title.replace(/[^\p{L}\p{N} _.-]+/gu, '-').trim() || 'route';
      return new File([f.make(Logic.named(pts(), route.closed), title)], `${safe}.${f.ext}`, { type: f.type });
    };
    // Teilen gibt es bewusst nicht: Chrome meldet es teils als möglich und lehnt diese Dateiarten dann ab
    const rows = FORMATS.map(f => el('div', { class: 'item' },
      el('span', {}, f.label, el('small', {}, '.' + f.ext)),
      el('button', {
        class: 'round download', title: 'Herunterladen', 'aria-label': `${f.label} herunterladen`,
        onclick: () => {
          download(file(f));
          // XCTrack öffnet die Datei nicht aus den Downloads heraus, nur über sein eigenes Menü
          if (f.ext !== 'xctsk') status.replaceChildren(el('div', { class: 'note info' }, `.${f.ext} heruntergeladen. Öffne die Datei in den Downloads mit deiner Navi-App.`));
          else status.replaceChildren(el('div', { class: 'note info' }, '.xctsk heruntergeladen. So lädst du sie direkt in XCTrack:',
            el('ol', {}, ['Navigation', 'Wegpunkte / XC Navigation', 'Menü mit den drei Punkten (⋮)', 'Aufgabe laden von …', 'Importieren aus einer Datei', 'Die Datei in den Downloads wählen'].map(t => el('li', {}, t))),
            'Oder per E-Mail (braucht Internet):',
            el('ol', {}, ['Die Datei als Anhang an dich selbst schicken', 'In der Mail den Anhang antippen', 'XCTrack wählen: Die Route öffnet sich als Wettkampfaufgabe, die du speichern kannst'].map(t => el('li', {}, t)))));
        }
      }, lineIcon(DOWNLOAD))));
    openDialog('Export', ln, el('div', { class: 'list' }, rows), status,
      el('p', { class: 'sub' }, 'Direkt an eine App teilen kann der Browser diese Dateien nicht. Das kommt mit der Android-App.'));
  }

  // ---------- Teilen ----------
  const shareLink = () => `${location.origin}${location.pathname}#route=${Logic.encodeShare(route, height, departure())}`;

  // Die Nachricht sagt dasselbe wie die App, auch wenn die Route so nicht fliegbar ist
  function shareText(link) {
    const all = pts(), w = wing(), s = route.start, base = startElev;
    const profile = wx && !nilWind ? Logic.profileAt(wx.wind, departure()) : null;
    const wind = profile && base != null ? Logic.windAt(profile, base + height) : null;
    const lines = [`🪂 Geplante Route ab ${s.name || `${s.lat.toFixed(4)}, ${s.lon.toFixed(4)}`}`];
    const date = new Date(departure()).toLocaleDateString('de-DE', { weekday: 'short', day: 'numeric', month: 'long' });
    lines.push(nilWind ? 'Ohne Wetter geplant (Nullwind)' : `${date}, Abflug ${clock(departure())} Uhr`);
    const time = speed => Logic.flight(all, speed, wind).hours;
    let flying = '';
    if (w) {
      const slow = time(w.closed), fast = time(w.open), say = h => h == null ? 'nicht fliegbar' : dur(h);
      flying = `, Flugzeit ${say(slow)} (Trimmer langsam) oder ${say(fast)} (schnell)${wind || nilWind ? '' : ', ohne Wind gerechnet'}`;
    }
    lines.push(km(Logic.totalDistance(all)) + flying);
    lines.push(base != null ? `Flughöhe ${fmtHeight(base + height)} AMSL${wind ? `, Wind dort ${fmtSpeed(wind.speed)} aus ${dirName(wind.dir)}` : ''}` : `Flughöhe ${fmtHeight(height)} über Start`);
    if (!nilWind) {
      const g = startSurface(profile);
      if (g && g.wind) lines.push(`Am Boden ${fmtSpeed(g.wind.speed)} aus ${dirName(g.wind.dir)}${g.gust != null ? `, Böen ${fmtSpeed(g.gust)}` : ''}`);
      lines.push(profile ? `Vorhersage ${Data.MODELS[model].name}, Stand ${new Date(wxAt).toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric' })} ${clock(wxAt)} Uhr` : 'Ohne Winddaten');
    }
    // „deine Grenze“ gilt nur für den Absender
    if (warned.length) lines.push('⚠️ Warnungen:', ...warned.map(t => '- ' + t.replace(/ \(deine Grenze: [^)]*\)/, '')));
    lines.push('Ohne Gewähr, bitte selbst prüfen.', 'Route öffnen: ' + link);
    return lines.join('\n');
  }

  function shareDialog() {
    if (pts().length < 2) return;
    const link = shareLink();
    const text = el('textarea', { class: 'text share-text', rows: '9', 'aria-label': 'Nachricht' });
    text.value = shareText(link);
    const status = el('div', { role: 'status' });
    const say = (cls, message) => status.replaceChildren(el('div', { class: 'note ' + cls }, message));
    const loading = !nilWind && (wxState === 'loading' || wxState === 'idle') || groundState === 'loading';
    const preview = el('div', { class: 'share-picture' }, el('p', { class: 'sub' }, 'Bild wird erstellt …'));
    const attach = el('input', { type: 'checkbox', checked: true });
    let picture = null; // muss vor dem Antippen fertig sein, sonst lehnt der Browser das Teilen ab
    const save = el('button', { type: 'button', class: 'btn', disabled: true, onclick: () => download(picture) }, lineIcon(DOWNLOAD), 'Bild speichern');
    const share = navigator.share && el('button', { type: 'button', class: 'btn primary', onclick: () => {
      const data = { text: text.value };
      if (attach.checked && picture && navigator.canShare?.({ files: [picture] })) data.files = [picture];
      navigator.share(data).catch(e => { if (e.name !== 'AbortError') say('warn', 'Teilen ging nicht. Kopiere den Text und speichere das Bild.'); });
    } }, lineIcon(SHARE), 'Teilen …');
    const copy = el('button', { type: 'button', class: 'btn', onclick: () => {
      const manual = () => { text.select(); say('warn', 'Der Text ist markiert: Kopiere ihn mit Strg+C oder über das Menü.'); };
      if (!navigator.clipboard) return manual();
      navigator.clipboard.writeText(text.value).then(() => say('info', 'Text kopiert.'), manual);
    } }, lineIcon(COPY), 'Text kopieren');
    // Ein Mail-Link kann nichts anhängen. Am Handy geht die Mail mit Bild über „Teilen“, am PC über die Zwischenablage.
    const touch = matchMedia('(pointer: coarse)').matches;
    let pictureFailed = false;
    const openMail = () => { location.href = `mailto:?subject=${encodeURIComponent('Geplante Route')}&body=${encodeURIComponent(text.value.replace(/\n/g, '\r\n'))}`; };
    // Erst der Hinweis, dann die Mail: sonst verdeckt das Mailprogramm ihn
    const mailAfter = (cls, message) => {
      status.replaceChildren(el('div', { class: 'note ' + cls }, message,
        el('div', { class: 'buttons' }, el('button', { type: 'button', class: 'btn small', onclick: openMail }, 'E-Mail öffnen'))));
      status.scrollIntoView({ block: 'nearest' });
    };
    const mail = el('button', { type: 'button', class: 'btn', onclick: () => {
      if (!attach.checked || pictureFailed) return openMail();
      if (!picture) return say('warn', 'Das Bild wird noch erstellt. Tippe gleich noch einmal auf „E-Mail“.');
      const byHand = () => { download(picture); mailAfter('warn', 'Das Bild wurde als route.png gespeichert. Hänge es in der Mail von Hand an.'); };
      if (!navigator.clipboard?.write || !window.ClipboardItem) return byHand();
      navigator.clipboard.write([new ClipboardItem({ 'image/png': picture })])
        .then(() => mailAfter('info', `Bild kopiert. Füge es in der Mail ${touch ? 'über „Einfügen“' : 'mit Strg+V (Mac: ⌘V)'} ein.`), byHand);
    } }, lineIcon(MAIL), 'E-Mail');
    // Wo „Teilen“ das Bild an die Mail-App geben kann, braucht es am Handy keinen eigenen Knopf
    const viaShare = () => !!(share && touch && attach.checked && picture && navigator.canShare?.({ files: [picture] }));
    const mailHint = el('p', { class: 'sub', hidden: true }, 'E-Mail mit Bild: „Teilen …“ antippen und die Mail-App wählen.');
    const choose = () => {
      mail.hidden = viaShare();
      mailHint.hidden = !mail.hidden;
      status.replaceChildren();
    };
    attach.addEventListener('change', choose);
    openDialog('Teilen',
      loading ? el('p', { class: 'note warn' }, 'Wetter oder Gelände laden noch. Warte kurz und öffne „Teilen“ neu.') : null,
      text, preview,
      el('label', { class: 'check' }, attach, 'Bild mitschicken'),
      el('div', { class: 'buttons share-buttons' }, share, copy, mail, save), mailHint, status,
      el('p', { class: 'sub' }, 'Der Link enthält die Route, die Namen ihrer Punkte, Flughöhe und Abflugzeit. Wer ihn hat, sieht das.'));
    const all = pts();
    routePicture(all, km(Logic.totalDistance(all)) + (route.start.name ? ' ab ' + route.start.name : '')).then(({ blob, map: withMap }) => {
      if (!preview.isConnected) return;
      if (!blob) throw new Error('kein Bild');
      picture = new File([blob], 'route.png', { type: 'image/png' });
      const url = URL.createObjectURL(blob);
      preview.replaceChildren(el('img', { src: url, alt: 'Bild der Route', onload: () => URL.revokeObjectURL(url) }),
        ...(withMap ? [] : [el('p', { class: 'sub' }, 'Die Karte ließ sich nicht laden, das Bild zeigt nur die Route.')]));
      save.disabled = false;
      choose();
    }).catch(() => { pictureFailed = true; preview.replaceChildren(el('p', { class: 'sub' }, 'Das Bild ließ sich nicht erstellen.')); });
  }

  // Ein geöffneter Link: die eigene Route wird nie ungefragt ersetzt
  function openShared() {
    if (!location.hash.startsWith('#route=')) return;
    const shared = Logic.decodeShare(location.hash.slice(7));
    window.history.replaceState(null, '', location.pathname + location.search);
    if (!shared) { openDialog('Geteilte Route', el('p', { class: 'note warn' }, 'Der Link enthält keine gültige Route. Vielleicht ist er unvollständig kopiert.')); return; }
    const load = () => {
      closeDialog();
      if (shared.height) { height = shared.height; store.set('height', height); }
      // nur eine Zeit übernehmen, die noch in der Zukunft und in der Vorhersage liegt
      const t = shared.departure;
      if (t && t >= thisMinute() && t < midnight(Date.now()) + (Data.DAYS - 1) * 86400e3) showDeparture(t);
      map.closePopup();
      edit(() => { route = shared.route; });
      fitRoute();
    };
    if (!route.start) { load(); return; }
    const all = Logic.routePoints(shared.route.start, shared.route.points, shared.route.closed);
    openDialog('Geteilte Route öffnen?',
      el('p', {}, `${shared.route.start.name ? `Ab ${shared.route.start.name}, ` : ''}${km(Logic.totalDistance(all))}. Sie ersetzt deine jetzige Route auf der Karte.`),
      el('p', { class: 'sub' }, '„Rückgängig“ holt deine Route zurück, solange die App offen ist. Dauerhaft behältst du sie über „Speichern / Laden“.'),
      el('div', { class: 'buttons' }, el('button', { type: 'button', class: 'btn primary', onclick: load }, 'Öffnen'),
        el('button', { type: 'button', class: 'btn', onclick: closeDialog }, 'Meine behalten')));
  }

  const PLACE = 'M12 21s7-6.1 7-11.5a7 7 0 0 0-14 0C5 14.9 12 21 12 21zM12 12a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z';
  const DOWNLOAD = 'M12 4v11M8 11l4 4 4-4M5 19h14';
  const SHARE = 'M18 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8.600 10.500l6.800-4M8.600 13.500l6.800 4';
  const COPY = 'M9 9h11v11H9zM5 15H4V4h11v1';
  const MAIL = 'M3 6h18v12H3zM3 7l9 7 9-7';
  const TRASH = 'M4 7h16M10 7V4h4v3M6 7l1 13h10l1-13M10 11v5M14 11v5';
  // Eigene Symbole vor den Überschriften: in der Leiste nach Kachel, in den Einstellungen nach Titel
  const WING = 'M2 10.500C4 3 20 3 22 10.500 17.500 7.800 6.500 7.800 2 10.500zM2.500 10.500l8 8M21.500 10.500l-8 8M12 21.200a1.700 1.700 0 1 0 0-3.400 1.700 1.700 0 0 0 0 3.400z';
  const HILL = 'M3 19l6-10 4 6 2.500-3.500L21 19z';
  const ICONS = {
    'warn-box': 'M12 4 2.8 20h18.4zM12 10.5v4M12 17.2v.01',
    'when-box': 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18zM12 7v5l3.500 2',
    'wing-box': WING,
    profile: HILL,
    'wind-card': 'M3 8h10a2.500 2.500 0 1 0-2.500-2.500M3 12h15a2.800 2.800 0 1 1-2.800 2.800M3 16h7a2.300 2.300 0 1 1-2.300 2.300',
    legs: 'M6 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM8 19h8a3.500 3.500 0 0 0 0-7H8a3.500 3.500 0 0 1 0-7h8',
    suggest: 'M8 20V5M4 9l4-4 4 4M16 4v15M12 15l4 4 4-4',
    heights: 'M4 5h16v14H4zM4 10h16M4 14.500h16M11 5v14',
    calm: 'M3 8c3-3 6-3 9 0s6 3 9 0M3 14c3-3 6-3 9 0s6 3 9 0M7 19.500h10',
    limit: 'M4 18a9 9 0 1 1 16 0M12 14l4-5M12 14v.01',
    fuel: 'M12 3s6.500 6.800 6.500 11.200a6.500 6.500 0 0 1-13 0C5.500 9.800 12 3 12 3z',
    save: 'M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6',
    'Favoriten': 'M12 3.500l2.600 5.400 5.900.800-4.300 4.100 1.100 5.900-5.300-2.900-5.300 2.900 1.100-5.900L3.500 9.700l5.900-.8z',
    'Einheiten': 'M3 16 16 3l5 5L8 21zM7 12l2 2M10 9l2 2M13 6l2 2',
    'Motorschirme (Schirm + Motor)': WING,
    'Warngrenzen': 'M4 7h10M18 7h2M16 5v4M4 17h2M10 17h10M8 15v4',
    'Wettermodell': 'M7 18a4 4 0 0 1-.400-8 5.500 5.500 0 0 1 10.700 1A3.500 3.500 0 0 1 17 18z',
    'Gelände': HILL,
    'Flugplätze auf der Karte': 'M12 21s7-6.100 7-11.500a7 7 0 0 0-14 0C5 14.900 12 21 12 21zM12 12a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5z'
  };
  const tileIcon = key => el('i', { class: 'ficon' }, lineIcon(ICONS[key]));

  function lineIcon(d, cls) {
    const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
    for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: cls ? 'currentColor' : 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: cls || '' })) svg.setAttribute(k, v);
    path.setAttribute('d', d);
    svg.append(path);
    return svg;
  }

  // ---------- Gespeicherte Routen ----------
  function routesDialog() {
    const [ln, name] = field('Aktuelle Route speichern als', { class: 'text', value: defaultName(), maxlength: '60' });
    const status = el('p', { class: 'sub', role: 'status' });
    const save = n => {
      routes = [{ id: uid(), name: n, route: JSON.parse(snapshot()), height }, ...routes.filter(r => r.name !== n)];
      if (store.set('routes', routes)) routesDialog();
      else status.textContent = 'Speichern ging nicht: Der Speicher ist voll oder gesperrt.';
    };
    openDialog('Speichern / Laden',
      route.start && el('form', {
        onsubmit: e => {
          e.preventDefault();
          const n = name.value.trim() || defaultName();
          if (!routes.some(r => r.name === n)) { save(n); return; }
          status.replaceChildren(`„${n}“ gibt es schon. `, el('button', { class: 'btn small', type: 'button', onclick: () => save(n) }, 'Überschreiben'));
        }
      }, ln, el('div', { class: 'buttons' }, el('button', { class: 'btn primary', type: 'submit' }, 'Speichern')), status),
      routes.length ? el('div', { class: 'list' }, routes.map(r => el('div', { class: 'item' },
        el('span', {}, r.name, el('small', {}, km(Logic.totalDistance(Logic.routePoints(r.route.start, r.route.points, r.route.closed))) + ` · ${fmtHeight(r.height)}`)),
        el('button', {
          class: 'btn small', onclick: () => {
            closeDialog();
            height = r.height;
            store.set('height', height);
            edit(() => { route = JSON.parse(JSON.stringify(r.route)); });
            fitRoute();
          }
        }, 'Öffnen'),
        el('button', { class: 'btn small icon', 'aria-label': 'Route löschen', title: 'Route löschen', onclick: () => { routes = routes.filter(x => x !== r); store.set('routes', routes); routesDialog(); } }, lineIcon(TRASH)))))
        : el('p', { class: 'sub' }, 'Noch keine gespeicherten Routen.'));
  }

  function fitRoute(points) {
    const all = points || pts().map(p => [p.lat, p.lon]);
    if (!all.length) return;
    // Platz für die Bedienelemente, die über der Karte liegen
    const { wide, left, top: covered } = freeMap();
    let top = covered + (wide ? 40 : 16);
    let bottom = wide ? 40 : $('#summary').offsetHeight + $('#actions').offsetHeight + 80;
    map.closePopup();
    // In sehr niedrigen Fenstern bleibt sonst kein Platz für die Karte selbst
    const k = Math.min(1, (map.getSize().y - 80) / (top + bottom));
    top *= k;
    bottom *= k;
    // Am Handy ist wenig Platz: Zwischenstufen beim Maßstab, damit die Fläche ihn wirklich nutzt
    const snap = map.options.zoomSnap;
    if (points && !wide) map.options.zoomSnap = 0.25;
    map.fitBounds(all, { paddingTopLeft: [left + 30, top], paddingBottomRight: [30, bottom], maxZoom: 14 });
    map.options.zoomSnap = snap;
  }

  // ---------- Bedienung ----------
  // Am Handy klappt die Kartenauswahl erst auf Antippen auf
  function showLayers(open) {
    $('#top').classList.toggle('layers-open', open);
    $('#btn-layers').setAttribute('aria-expanded', open);
  }
  $('#btn-layers').addEventListener('click', () => showLayers(!$('#top').classList.contains('layers-open')));
  $('#layers').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { setLayer(b.dataset.layer); showLayers(false); } });
  map.on('click movestart', () => showLayers(false));
  $('#q').addEventListener('focus', () => showLayers(false));
  $('#btn-settings').addEventListener('click', settings);
  $('#btn-info').addEventListener('click', infoDialog);
  $('#btn-locate').addEventListener('click', () => locate());
  $('#btn-fit').addEventListener('click', () => { setSheet(false); fitRoute(); });
  // Beim Einschalten und beim Wechsel der Art die ganze Fläche zeigen, sonst bleibt der Ausschnitt
  const fitRange = () => { if (rangeArea.length) fitRoute(rangeArea); };
  $('#btn-range').addEventListener('click', () => { rangeOn = !rangeOn; map.closePopup(); render(); if (rangeOn) { setSheet(false); fitRange(); } });
  $('#range-info').addEventListener('click', () => showRangeInfo(!$('#range-box').classList.contains('info')));
  $('#range-mode').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    rangeBack = b.dataset.mode === 'back';
    showRangeInfo(false);
    render();
    fitRange();
  });
  $('#dlg-x').addEventListener('click', closeDialog);
  $('#dlg-back').addEventListener('click', () => settings());
  $('#q').addEventListener('input', showResults);
  $('#q').addEventListener('focus', showResults);
  $('#q').addEventListener('keydown', e => { if (e.key === 'Enter') { const first = $('#results button'); if (first) first.click(); } });
  $('#summary').addEventListener('click', () => setSheet(!$('#sheet').classList.contains('open')));

  // Unteren Bereich mit dem Finger hoch- und herunterziehen (nur im schmalen Layout)
  let swipe = null, swiped = false;
  for (const part of [$('#summary'), $('#actions')]) {
    part.addEventListener('pointerdown', e => { swipe = { y: e.clientY, id: e.pointerId, drag: null }; swiped = false; });
    part.addEventListener('pointermove', e => {
      if (!swipe || e.pointerId !== swipe.id || innerWidth >= 820) return;
      if (!swipe.drag) {
        if (Math.abs(e.clientY - swipe.y) < 10) return;
        swiped = true;
        swipe.drag = startDrag(swipe.y);
        try { e.target.setPointerCapture(e.pointerId); } catch { /* Zeiger schon weg */ }
      }
      swipe.drag.move(e.clientY);
    });
    const release = e => {
      if (!swipe || e.pointerId !== swipe.id) return;
      if (swipe.drag) swipe.drag.end();
      swipe = null;
    };
    part.addEventListener('pointerup', release);
    part.addEventListener('pointercancel', release);
  }
  // Wischen soll nicht zusätzlich als Antippen eines Knopfs zählen.
  // Auf ein Wischen folgt oft kein Klick: Die nächste Berührung fängt wieder neu an.
  $('#sheet').addEventListener('pointerdown', () => { swiped = false; }, true);
  $('#sheet').addEventListener('click', e => { if (swiped) { swiped = false; e.stopPropagation(); e.preventDefault(); } }, true);
  // Im geöffneten Bereich: ganz oben angekommen, zieht Wischen nach unten den Bereich zu
  let pull = null;
  $('#body').addEventListener('touchstart', e => {
    pull = innerWidth < 820 && $('#body').scrollTop <= 0 && e.target.type !== 'range' ? { x: e.touches[0].clientX, y: e.touches[0].clientY, drag: null } : null;
  }, { passive: true });
  $('#body').addEventListener('touchmove', e => {
    if (!pull) return;
    const y = e.touches[0].clientY, dy = y - pull.y, dx = e.touches[0].clientX - pull.x;
    if (!pull.drag) {
      if (dy < 0 || Math.abs(dx) > Math.abs(dy)) { if (Math.abs(dx) > 6 || Math.abs(dy) > 6) pull = null; return; }
      if (e.cancelable) e.preventDefault();
      if (dy < 10) return;
      pull.drag = startDrag(pull.y);
    } else if (e.cancelable) e.preventDefault();
    pull.drag.move(y);
  }, { passive: false });
  const releasePull = () => { if (pull && pull.drag) pull.drag.end(); pull = null; };
  $('#body').addEventListener('touchend', releasePull);
  $('#body').addEventListener('touchcancel', releasePull);

  // Ein Knopf für alle: Ist eine sichtbare Kachel zu, klappt er auf, sonst zu
  const tiles = () => [...document.querySelectorAll('#body > details')];
  const anyFolded = () => tiles().some(b => !b.hidden && !b.open);
  const labelFold = () => { $('#btn-fold').textContent = anyFolded() ? 'Alle aufklappen' : 'Alle zuklappen'; };
  $('#btn-fold').addEventListener('click', () => {
    const open = anyFolded();
    for (const box of tiles()) box.open = open;
    labelFold();
  });
  // Kacheln auf- und zuklappen; das Gerät merkt sich den Stand
  const folds = store.get('folds', {});
  for (const box of tiles()) {
    box.querySelector('summary').prepend(tileIcon(box.id));
    if (box.id in folds) box.open = folds[box.id];
    box.addEventListener('toggle', () => {
      labelFold();
      if (folds[box.id] === box.open) return;
      folds[box.id] = box.open;
      store.set('folds', { ...store.get('folds', {}), [box.id]: box.open });
      // Das Höhenprofil kennt seine Breite erst, wenn es sichtbar ist
      if (box.id === 'profile') { if (!box.open) profileAt = null; render(); }
    });
  }
  $('#btn-close').addEventListener('click', () => { map.closePopup(); edit(() => { route.closed = !route.closed; }); });
  $('#btn-undo').addEventListener('click', undo);
  $('#btn-export').addEventListener('click', exportDialog);
  $('#btn-share').addEventListener('click', shareDialog);
  // Link angetippt, während die App schon offen ist
  addEventListener('hashchange', () => { if (!consent.open) openShared(); });
  $('#btn-routes').addEventListener('click', routesDialog);
  $('#btn-clear').addEventListener('click', () => { map.closePopup(); clearRoute(); });
  $('#weather-mode').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || (b.dataset.mode === 'nil') === nilWind) return;
    nilWind = b.dataset.mode === 'nil';
    update();
  });
  $('#wing').addEventListener('change', e => { wingId = e.target.value; store.set('wingId', wingId); render(); });
  $('#height').addEventListener('input', e => setHeight(+e.target.value));
  const timeChanged = () => { keepFuture(); render(); };
  $('#day').addEventListener('change', timeChanged);
  // erst beim Verlassen prüfen, sonst springt das Feld schon während des Tippens
  $('#time').addEventListener('change', () => { if (document.activeElement !== $('#time')) keepFuture(); render(); });
  $('#time').addEventListener('blur', timeChanged);
  $('#time-list').addEventListener('change', e => { $('#time').value = e.target.value; keepFuture(); render(); });
  $('#btn-now').addEventListener('click', () => { showDeparture(thisMinute()); render(); });
  // Verstreicht die gewählte Zeit, rückt sie mit der Uhr weiter
  setInterval(() => { if (document.activeElement !== $('#time') && document.activeElement !== $('#time-list') && keepFuture()) render(); }, 20e3);
  document.addEventListener('keydown', e => {
    if (dlg.open || consent.open || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) {
      if (e.key === 'Escape') $('#results').hidden = true;
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selected != null) { e.preventDefault(); const i = selected; map.closePopup(); removePoint(i); }
    else if (e.key === 'Escape') { map.closePopup(); $('#results').hidden = true; if (tapHandler) { tapHandler = null; render(); } }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (keepFuture()) render();
    if (route.start) loadEnvironment();
  });
  // Leaflet soll Antippen auf den Bedienelementen nicht als Kartenklick werten
  for (const id of ['#top', '#sheet']) { L.DomEvent.disableClickPropagation($(id)); L.DomEvent.disableScrollPropagation($(id)); }

  // ---------- Hinweis beim ersten Start ----------
  // Erst erhöhen, wenn sich der Text wesentlich ändert: Dann muss neu bestätigt werden
  // Erster Start: Standort nur auf Antippen, sonst suchen oder einfach schließen
  function welcome(problem) {
    const search = () => { closeDialog(); $('#q').focus(); };
    const here = el('button', { type: 'button', class: 'btn primary', onclick: () => {
      here.disabled = true;
      here.textContent = 'Standort wird gesucht …';
      // Wer das Fenster inzwischen geschlossen hat, wird nicht noch einmal gefragt
      const waiting = () => dlg.open && here.isConnected;
      locate({
        found: p => { if (waiting()) { closeDialog(); showPlace(p); } },
        failed: text => { if (waiting()) welcome(text); else flash(text); }
      });
    } }, 'Meinen Standort verwenden');
    openDialog('Wo möchtest du starten?',
      problem ? el('p', { class: 'note warn' }, problem) : null,
      el('div', { class: 'buttons stack' }, here, el('button', { type: 'button', class: problem ? 'btn primary' : 'btn', onclick: search }, 'Ort suchen')));
  }
  function greet() {
    openShared();
    if (!store.get('welcome', false)) return;
    store.set('welcome', false);
    if (!route.start) welcome();
  }

  const CONSENT = 1;
  const consent = $('#consent');
  if (store.get('consent', 0) < CONSENT) {
    consent.addEventListener('cancel', e => e.preventDefault()); // Esc schließt nicht
    // Manche Browser schließen beim zweiten Esc trotzdem: dann wieder öffnen
    consent.addEventListener('close', () => { if (consent.dataset.ok !== '1') consent.showModal(); });
    $('#consent-ok').addEventListener('click', () => { consent.dataset.ok = '1'; store.set('consent', CONSENT); consent.close(); greet(); });
    consent.showModal();
  }

  // ---------- Start ----------
  setLayer(store.get('layer', 'map'));
  fillWings();
  showDeparture((Math.floor(Date.now() / 3600e3) + 1) * 3600e3); // Vorschlag: nächste volle Stunde
  drawFavs();
  drawRoute();
  update();
  if (route.start) fitRoute();
  if (!consent.open) greet(); // neu geladen, bevor die Frage kam
  Data.airfields().then(list => { fields = list; drawFields(); if (document.activeElement === $('#q')) showResults(); },
    () => { $('#hint').textContent = 'Die Flugplatzliste konnte nicht geladen werden.'; });
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js').catch(() => { });
})();
