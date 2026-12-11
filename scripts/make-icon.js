'use strict';

/**
 * Generates media/icon.png (256x256) without any image dependencies.
 * Run with: npm run icons
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SIZE = 256;
const SS = 3;

const BG_TOP = [13, 17, 23];
const BG_BOTTOM = [22, 27, 34];
const BORDER = [48, 54, 61];
const LINE = [201, 209, 217];
const BLUE = [88, 166, 255];
const GREEN = [63, 185, 80];
const WHITE = [230, 237, 243];

function insideRoundedRect(x, y, inset, radius) {
  const min = inset;
  const max = SIZE - inset;
  if (x < min || x > max || y < min || y > max) {
    return false;
  }
  const r = Math.min(radius, (max - min) / 2);
  if (x >= min + r && x <= max - r) return true;
  if (y >= min + r && y <= max - r) return true;
  const cx = x < min + r ? min + r : max - r;
  const cy = y < min + r ? min + r : max - r;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  let t = lengthSquared === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / lengthSquared;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function circleDistance(px, py, cx, cy) {
  return Math.hypot(px - cx, py - cy);
}

const BEZIER = (() => {
  const points = [];
  const steps = 48;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    points.push([
      u * u * 96 + 2 * u * t * 166 + t * t * 172,
      u * u * 138 + 2 * u * t * 138 + t * t * 92,
    ]);
  }
  return points;
})();

function bezierDistance(x, y) {
  let best = Infinity;
  for (let i = 0; i < BEZIER.length - 1; i++) {
    const [ax, ay] = BEZIER[i];
    const [bx, by] = BEZIER[i + 1];
    const d = segmentDistance(x, y, ax, ay, bx, by);
    if (d < best) best = d;
  }
  return best;
}

function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function shade(x, y) {
  if (!insideRoundedRect(x, y, 0, 52)) {
    return [0, 0, 0, 0];
  }
  let color = mix(BG_TOP, BG_BOTTOM, y / SIZE);
  if (!insideRoundedRect(x, y, 3, 49)) {
    color = BORDER;
  }
  if (segmentDistance(x, y, 96, 52, 96, 204) <= 7) {
    color = LINE;
  }
  if (bezierDistance(x, y) <= 6) {
    color = LINE;
  }
  if (circleDistance(x, y, 96, 52) <= 25) {
    color = BLUE;
  }
  if (circleDistance(x, y, 172, 92) <= 21) {
    color = GREEN;
  }
  if (circleDistance(x, y, 96, 204) <= 20) {
    color = WHITE;
  }
  return [color[0], color[1], color[2], 255];
}

function render() {
  const pixels = Buffer.alloc(SIZE * SIZE * 4);
  const samples = SS * SS;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const [pr, pg, pb, pa] = shade(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS);
          r += pr;
          g += pg;
          b += pb;
          a += pa;
        }
      }
      const offset = (y * SIZE + x) * 4;
      pixels[offset] = Math.round(r / samples);
      pixels[offset + 1] = Math.round(g / samples);
      pixels[offset + 2] = Math.round(b / samples);
      pixels[offset + 3] = Math.round(a / samples);
    }
  }
  return pixels;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) {
    c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function encodePng(pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIZE, 0);
  header.writeUInt32BE(SIZE, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  const stride = SIZE * 4;
  const raw = Buffer.alloc((stride + 1) * SIZE);
  for (let y = 0; y < SIZE; y++) {
    raw[y * (stride + 1)] = 0;
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const target = path.join(__dirname, '..', 'media', 'icon.png');
fs.writeFileSync(target, encodePng(render()));
console.log(`Wrote ${target}`);
