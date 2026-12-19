const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const manifest = require('../package.json').pebble;
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function start(storage = new Map()) {
  let source, config;
  const refresh = [];
  vm.runInNewContext(read(manifest.plugin.script), {
    Pebble: {
      registerSourceHandler(fn) { source = fn; },
      registerConfigHandler(fn) { config = fn; },
      refreshSources(keys) { refresh.push(...keys); },
    },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, data) => storage.set(key, data),
      removeItem: key => storage.delete(key),
    },
    btoa, atob,
  });
  function send(type, photo, w, h) {
    let result;
    config({ type, photo, w, h }, value => { result = value; });
    return result;
  }
  function request(iconPixelSize, properties) {
    let result;
    source({ category: 'image', item: 'photo', iconPixelSize, properties },
      { data({ instances }) { result = instances[0]; } });
    return result;
  }
  return { refresh, send, request };
}
function photo(width, height, colors, mode = 'fill') {
  return { width, height, data: Buffer.from(colors).toString('base64'), mode };
}
function unpack({ pixels, palette, width, height }) {
  const raw = Buffer.from(pixels, 'base64'), table = Buffer.from(palette, 'base64');
  const stride = Math.ceil(width / 2);
  assert.equal(raw.length, stride * height);
  assert.ok(table.length >= 1 && table.length <= 16);
  return Array.from({ length: width * height }, (_, i) => {
    const x = i % width;
    const b = raw[Math.floor(i / width) * stride + (x >> 1)];
    const color = table[x % 2 ? b & 15 : b >> 4];
    assert.notEqual(color, undefined);
    return color;
  });
}

test('a preview is private until saved, changes refresh the stable source, removal survives restart', () => {
  const storage = new Map();
  const first = start(storage);
  const a = photo(1, 1, [255]);
  assert.deepEqual(unpack(first.send('preview', a, 1, 1).bitmap), [255]);
  assert.equal(first.request({ w: 1, h: 1 }), undefined);
  assert.equal(first.send('save', a).ok, true);
  assert.deepEqual(first.refresh, ['image/photo']);
  const next = start(storage);
  assert.equal(next.send('load').photo.data, a.data);
  const prev = next.request({ w: 1, h: 1 });
  assert.deepEqual(unpack(prev.properties.picture.image), [255]);
  next.send('save', photo(1, 1, [192]));
  const replaced = next.request({ w: 1, h: 1 });
  assert.equal(prev.instanceId, replaced.instanceId);
  assert.deepEqual(unpack(replaced.properties.picture.image), [192]);
  next.send('remove');
  assert.equal(start(storage).request({ w: 1, h: 1 }), undefined);
  assert.deepEqual(next.refresh, ['image/photo', 'image/photo']);
});

test('only include a bitmap when the consumer asks for one with a pixel size', () => {
  const { request, send } = start();
  send('save', photo(1, 1, [255]));
  assert.equal(request().properties.picture, undefined);
  assert.equal(request({ w: 1, h: 1 }, ['name']).properties.picture, undefined);
  assert.equal(request({ w: 1, h: 1 }, ['picture']).properties.picture.image.width, 1);
});

test('rows have high nibble first, odd widths have padding, transparency survives', () => {
  const { send } = start();
  const input = [0, 240, 195, 252, 192, 255];
  const b = send('preview', photo(3, 2, input), 3, 2).bitmap;
  assert.deepEqual(unpack(b), input);
  const bytes = Buffer.from(b.pixels, 'base64');
  assert.equal(bytes[1] & 15, 0);
  assert.equal(bytes[3] & 15, 0);
});

test('fit keeps all pixels with transparent padding and fill crops around the center', () => {
  const { send } = start();
  const wide = photo(4, 2, [192, 195, 240, 255, 192, 195, 240, 255]);
  assert.deepEqual(unpack(send('preview', wide, 2, 2).bitmap), [195, 240, 195, 240]);
  wide.mode = 'fit';
  assert.deepEqual(unpack(send('preview', wide, 4, 4).bitmap),
    [0,0,0,0, 192,195,240,255, 192,195,240,255, 0,0,0,0]);
});

test('full screens and smaller layers get exactly the preview with at most 16 colors', () => {
  const { send, request } = start();
  const rgb = Array.from({ length: 300 * 300 }, (_, i) => 192 + (i % 64));
  const input = photo(300, 300, rgb);
  assert.ok(send('save', input).ok);
  for (const [w,h] of [[200,228], [260,260], [180,180], [144,168], [51,29], [1,1]]) {
    const expected = send('preview', input, w, h).bitmap;
    const actual = request({ w, h }).properties.picture.image;
    assert.deepEqual(actual, expected);
    assert.equal(actual.width, w);
    assert.equal(actual.height, h);
    assert.equal(unpack(actual).length, w*h);
  }
});

test('malformed inputs cannot replace the published picture', () => {
  const { send, request } = start();
  const input = photo(1, 1, [252]);
  send('save', input);
  for (const bad of [null, { ...input, width: 301 }, { ...input, data: '?' },
      { ...input, height: 2 }, { ...input, mode: 'other' }]) {
    assert.ok(send('save', bad).error);
  }
  assert.ok(send('preview', input, 261, 1).error);
  assert.deepEqual(unpack(request({ w: 1, h: 1 }).properties.picture.image), [252]);
});
