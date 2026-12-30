// Bild der Route zum Teilen: Kartenkacheln von OpenStreetMap, ohne Netz eine schlichte Zeichnung.
(function (root) {
  const PIXELS = 1080; // Breite des gespeicherten Bilds
  const tile = (z, x, y) => new Promise((done, fail) => {
    const img = new Image(), timer = setTimeout(fail, 6000);
    img.crossOrigin = 'anonymous'; // sonst darf das Bild nicht gespeichert werden
    img.onload = () => { clearTimeout(timer); done(img); };
    img.onerror = () => { clearTimeout(timer); fail(); };
    img.src = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
  });

  // points: die Route in Reihenfolge (lat, lon); caption: Zeile unten links
  async function routePicture(points, caption) {
    const { width: W, height: H, z, f, left, top, at } = Logic.pictureFrame(points);
    const canvas = document.createElement('canvas'), k = PIXELS / W;
    canvas.width = PIXELS;
    canvas.height = Math.round(H * k);
    const c = canvas.getContext('2d');
    c.scale(k, k);
    c.fillStyle = '#e8eef1';
    c.fillRect(0, 0, W, H);
    let map = true;
    try {
      const jobs = [], n = 2 ** z;
      for (let x = Math.floor(left / 256); x * 256 < left + W / f; x++) {
        for (let y = Math.floor(top / 256); y * 256 < top + H / f; y++) {
          if (y < 0 || y >= n) continue;
          jobs.push(tile(z, ((x % n) + n) % n, y).then(img => [img, x, y]));
        }
      }
      // Kanten auf ganze Bildpunkte, sonst bleiben feine Fugen zwischen den Kacheln
      const edge = (v, origin) => Math.round((v * 256 - origin) * f * k) / k;
      for (const [img, x, y] of await Promise.all(jobs)) {
        c.drawImage(img, edge(x, left), edge(y, top), edge(x + 1, left) - edge(x, left), edge(y + 1, top) - edge(y, top));
      }
    } catch {
      map = false;
      c.fillStyle = '#e8eef1';
      c.fillRect(0, 0, W, H);
    }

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
      const width = Math.min(c.measureText(text).width + 16, W - 16), height = size + 12;
      const x = align === 'right' ? W - width : 8, y = align === 'right' ? H - height : H - height - 26;
      c.fillStyle = fill;
      c.fillRect(x, y, width, height);
      c.fillStyle = ink;
      c.textBaseline = 'middle';
      c.fillText(text, x + 8, y + height / 2 + 1, width - 16);
    };
    box(caption, 18, 700, 'left', '#10263a', '#fff');
    // Die Quelle gehört ins Bild (Lizenz der Karte)
    if (map) box('© OpenStreetMap-Mitwirkende', 11, 400, 'right', 'rgba(255,255,255,.85)', '#10263a');
    const blob = await new Promise(done => canvas.toBlob(done, 'image/png'));
    return { blob, map };
  }
  root.routePicture = routePicture;
})(window);
