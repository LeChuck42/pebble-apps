// Only reduced, metadata-free pixels cross the config bridge. The saved master
// uses one Pebble ARGB8 byte per pixel, independent of the preview watch.
const KEY = 'image.v1';

function validSize(w, h, max) {
  return Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= max && h <= max;
}

function decode(photo) {
  if (!photo || !validSize(photo.width, photo.height, 300) ||
      typeof photo.data !== 'string' || photo.data.length > 120000 ||
      !['fill', 'fit'].includes(photo.mode)) throw Error('Invalid picture.');
  const bytes = atob(photo.data);
  if (bytes.length !== photo.width * photo.height) throw Error('Incomplete picture.');
  return bytes;
}

// Preserve common colors first, then spend remaining entries on contrasting
// detail (e.g. a few bright lights in a dark scene). Transparent padding is exact.
function distance(a, b) {
  function diff(shift) { return ((a >> shift) & 3) - ((b >> shift) & 3); }
  return 3 * diff(2) ** 2 + 2 * diff(4) ** 2 + diff(0) ** 2;
}

function indexColors(colors) {
  const count = new Uint32Array(256);
  for (const color of colors) count[color]++;
  const palette = count[0] ? [0] : [];
  const used = [];
  for (let i = 192; i < 256; i++) if (count[i]) used.push(i);
  const nearest = new Uint8Array(256);
  const error = new Uint8Array(256).fill(255);
  while (palette.length < 16) {
    let best = 0, score = 0;
    for (const c of used) {
      const next = Math.sqrt(count[c]) * error[c];
      if (next > score) { best = c; score = next; }
    }
    if (!score) break;
    for (const c of used) {
      const d = distance(c, best);
      if (d < error[c]) { error[c] = d; nearest[c] = palette.length; }
    }
    palette.push(best);
  }
  return { palette, nearest };
}

function bitmap(photo, w, h) {
  if (!validSize(w, h, 260)) throw Error('Invalid image dimensions.');
  const raw = decode(photo);
  const scale = (photo.mode === 'fill' ? Math.max : Math.min)(w / photo.width, h / photo.height);
  const colors = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.floor((y + 0.5 - h / 2) / scale + photo.height / 2);
    if (sy < 0 || sy >= photo.height) continue;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor((x + 0.5 - w / 2) / scale + photo.width / 2);
      if (sx >= 0 && sx < photo.width) {
        const c = raw.charCodeAt(sy * photo.width + sx);
        colors[y * w + x] = c >= 192 ? c : 0;
      }
    }
  }
  const { palette, nearest } = indexColors(colors);
  // First pixel in the high nibble. Each row starts at a byte boundary.
  let packed = '';
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x += 2) {
      const i = y * w + x;
      packed += String.fromCharCode((nearest[colors[i]] << 4) |
        (x + 1 < w ? nearest[colors[i + 1]] : 0));
    }
  }
  return { width: w, height: h, pixels: btoa(packed), palette: btoa(String.fromCharCode(...palette)) };
}

function saved() {
  try {
    const photo = JSON.parse(localStorage.getItem(KEY));
    if (photo) decode(photo);
    return photo;
  } catch (_) { return null; }
}

Pebble.registerSourceHandler(function (request, respond) {
  const photo = saved();
  if (!photo) return respond.data({ instances: [] });
  const props = { name: { shortText: { text: 'My photo' } } };
  const size = request.iconPixelSize;
  if (size && (!request.properties || request.properties.includes('picture'))) {
    props.picture = { image: bitmap(photo, size.w, size.h) };
  }
  respond.data({ instances: [{ instanceId: 'photo', properties: props }] });
});

Pebble.registerConfigHandler(function (message, respond) {
  try {
    switch (message.type) {
      case 'load': return respond({ photo: saved() });
      case 'preview': return respond({ bitmap: bitmap(message.photo, message.w, message.h) });
      case 'save': {
        const { width, height, data, mode } = message.photo;
        const photo = { width, height, data, mode };
        decode(photo);
        localStorage.setItem(KEY, JSON.stringify(photo));
        break;
      }
      case 'remove': localStorage.removeItem(KEY); break;
      default: throw Error('Unknown request.');
    }
    Pebble.refreshSources(['image/photo']);
    respond({ ok: true });
  } catch (e) {
    respond({ error: e.message || 'Could not update the picture.' });
  }
});
