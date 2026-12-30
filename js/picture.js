// Bild der Route zum Teilen: Kartenkacheln von OpenStreetMap, ohne Netz eine schlichte Zeichnung.
(function (root) {
  const SIZE = 540, SCALE = 2; // gezeichnet in 540 Punkten, gespeichert mit 1080
  const world = (p, z) => {
    const n = 256 * 2 ** z, sin = Math.sin(p.lat * Math.PI / 180);
    return [(p.lon + 180) / 360 * n, (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * n];
  };
  const tile = (z, x, y) => new Promise((done, fail) => {
    const img = new Image(), timer = setTimeout(fail, 6000);
    img.crossOrigin = 'anonymous'; // sonst darf das Bild nicht gespeichert werden
    img.onload = () => { clearTimeout(timer); done(img); };
    img.onerror = () => { clearTimeout(timer); fail(); };
    img.src = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
  });

  // points: die Route in Reihenfolge (lat, lon); caption: Zeile unten links
  async function routePicture(points, caption) {
    let z = 14, xy, w, h;
    for (;; z--) {
      xy = points.map(p => world(p, z));
      const xs = xy.map(p => p[0]), ys = xy.map(p => p[1]);
      w = [Math.min(...xs), Math.max(...xs)];
      h = [Math.min(...ys), Math.max(...ys)];
      if (z === 3 || (w[1] - w[0] <= SIZE - 90 && h[1] - h[0] <= SIZE - 140)) break;
    }
    const left = Math.round((w[0] + w[1] - SIZE) / 2), top = Math.round((h[0] + h[1] - SIZE) / 2);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = SIZE * SCALE;
    const c = canvas.getContext('2d');
    c.scale(SCALE, SCALE);
    c.fillStyle = '#e8eef1';
    c.fillRect(0, 0, SIZE, SIZE);
    let map = true;
    try {
      const jobs = [], n = 2 ** z;
      for (let x = Math.floor(left / 256); x * 256 < left + SIZE; x++) {
        for (let y = Math.floor(top / 256); y * 256 < top + SIZE; y++) {
          if (y < 0 || y >= n) continue;
          jobs.push(tile(z, ((x % n) + n) % n, y).then(img => [img, x * 256 - left, y * 256 - top]));
        }
      }
      for (const [img, x, y] of await Promise.all(jobs)) c.drawImage(img, x, y, 256, 256);
    } catch {
      map = false;
      c.fillStyle = '#e8eef1';
      c.fillRect(0, 0, SIZE, SIZE);
    }

    const at = xy.map(([x, y]) => [x - left, y - top]);
    const stroke = (color, width) => {
      c.beginPath();
      at.forEach(([x, y], i) => i ? c.lineTo(x, y) : c.moveTo(x, y));
      c.strokeStyle = color;
      c.lineWidth = width;
      c.stroke();
    };
    c.lineJoin = c.lineCap = 'round';
    stroke('#fff', 8);
    stroke('#c2188b', 4.5);
    const dot = ([x, y], radius, color) => {
      c.beginPath();
      c.arc(x, y, radius, 0, 2 * Math.PI);
      c.fillStyle = color;
      c.fill();
      c.lineWidth = 2.5;
      c.strokeStyle = '#fff';
      c.stroke();
    };
    at.slice(1).forEach(p => dot(p, 5, '#c2188b'));
    dot(at[0], 9, '#0b5a8a');

    const box = (text, size, weight, align, fill, ink) => {
      c.font = `${weight} ${size}px system-ui, sans-serif`;
      const width = Math.min(c.measureText(text).width + 16, SIZE - 16), height = size + 12;
      const x = align === 'right' ? SIZE - width : 8, y = align === 'right' ? SIZE - height : SIZE - height - 28;
      c.fillStyle = fill;
      c.fillRect(x, y, width, height);
      c.fillStyle = ink;
      c.textBaseline = 'middle';
      c.fillText(text, x + 8, y + height / 2 + 1, width - 16);
    };
    box(caption, 19, 700, 'left', '#10263a', '#fff');
    // Die Quelle gehört ins Bild (Lizenz der Karte)
    if (map) box('© OpenStreetMap-Mitwirkende', 12, 400, 'right', 'rgba(255,255,255,.85)', '#10263a');
    const blob = await new Promise(done => canvas.toBlob(done, 'image/png'));
    return { blob, map };
  }
  root.routePicture = routePicture;
})(window);
