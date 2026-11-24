#!/usr/bin/env node
// Generates the PWA / home-screen icons (assets/pwa/*.png) from the AgentMaestro logo
// geometry (assets/logo.svg) without any image dependency: a tiny rasterizer with
// 4x4 supersampling + a minimal PNG encoder on node:zlib. Re-run after a logo change:
//   node scripts/gen-pwa-icons.mjs
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const OUT_DIR = fileURLToPath(new URL('../assets/pwa/', import.meta.url));

// Logo geometry in the 24x24 viewBox of assets/logo.svg.
const HEX = [[12, 2], [20.5, 7], [20.5, 17], [12, 22], [3.5, 17], [3.5, 7]];
const BBOX = { x0: 3.5, y0: 2, w: 17, h: 20 };
const CIRCLE = { cx: 12, cy: 12, r: 3.2 };
const GRAD_FROM = [0x38, 0xbd, 0xf8];
const GRAD_TO = [0x8b, 0x5c, 0xf6];
const DOT = [0x0e, 0x12, 0x26];
const BG = [0x0d, 0x11, 0x17]; // opaque: iOS fills transparent touch icons black anyway
// The logo spans 20 of 24 units; scale it so it covers ~60 % of the icon —
// inside the 80 % safe zone of maskable icons.
const LOGO_FRACTION = 0.6;

function insidePolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Colour of a point in logo units, or null for background. */
function logoColor(x, y) {
  if (!insidePolygon(x, y, HEX)) return null;
  if ((x - CIRCLE.cx) ** 2 + (y - CIRCLE.cy) ** 2 <= CIRCLE.r ** 2) return DOT;
  // objectBoundingBox gradient from (0,0) to (1,1).
  const t = Math.min(1, Math.max(0, ((x - BBOX.x0) / BBOX.w + (y - BBOX.y0) / BBOX.h) / 2));
  return GRAD_FROM.map((c, i) => c + (GRAD_TO[i] - c) * t);
}

function render(size) {
  const scale = (size * LOGO_FRACTION) / 20; // px per logo unit (logo height = 20 units)
  const offX = size / 2 - 12 * scale;
  const offY = size / 2 - 12 * scale;
  const SS = 4;
  const rgb = Buffer.alloc(size * size * 3);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const lx = (px + (sx + 0.5) / SS - offX) / scale;
          const ly = (py + (sy + 0.5) / SS - offY) / scale;
          const c = logoColor(lx, ly) ?? BG;
          r += c[0]; g += c[1]; b += c[2];
        }
      }
      const o = (py * size + px) * 3;
      rgb[o] = Math.round(r / (SS * SS));
      rgb[o + 1] = Math.round(g / (SS * SS));
      rgb[o + 2] = Math.round(b / (SS * SS));
    }
  }
  return encodePng(size, size, rgb);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0; // filter: none
    rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(OUT_DIR, { recursive: true });
for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]]) {
  writeFileSync(OUT_DIR + name, render(size));
  console.log(`wrote assets/pwa/${name} (${size}x${size})`);
}
