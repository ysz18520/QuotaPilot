const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const buildDir = path.join(__dirname, '..', 'build');
fs.mkdirSync(buildDir, { recursive: true });

// Minimal pure-Node RGBA -> PNG encoder
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Wrap one or more PNG buffers inside an ICO container (Windows Vista+ native PNG-in-ICO)
function encodeICO(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // icon type
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;
  for (const { size, png } of pngEntries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }
  return Buffer.concat([header, ...dirEntries, ...pngEntries.map((e) => e.png)]);
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function drawAppIcon(size, accentRgb, badgeRgb = null) {
  const rgba = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const pad = size * 0.06;
  const half = size / 2 - pad;
  const corner = size * 0.22;

  const setPixel = (x, y, r, g, b, a) => {
    const idx = (y * size + x) * 4;
    const srcA = a / 255;
    const dstA = rgba[idx + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 0) return;
    rgba[idx] = Math.round((r * srcA + rgba[idx] * dstA * (1 - srcA)) / outA);
    rgba[idx + 1] = Math.round((g * srcA + rgba[idx + 1] * dstA * (1 - srcA)) / outA);
    rgba[idx + 2] = Math.round((b * srcA + rgba[idx + 2] * dstA * (1 - srcA)) / outA);
    rgba[idx + 3] = Math.round(outA * 255);
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Rounded square SDF
      const dx = Math.abs(x - cx) - (half - corner);
      const dy = Math.abs(y - cy) - (half - corner);
      const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
      const inside = Math.min(Math.max(dx, dy), 0);
      const sdf = outside + inside - corner;

      if (sdf < 1) {
        const cov = clamp(0.5 - sdf, 0, 1);
        const t = (x + y) / (size * 2);
        const r = Math.round(accentRgb[0] * (1 - t * 0.22));
        const g = Math.round(accentRgb[1] * (1 - t * 0.16));
        const b = Math.round(clamp(accentRgb[2] * (1 + t * 0.08), 0, 255));
        setPixel(x, y, r, g, b, Math.round(cov * 255));
      }

      // Quota ring (270-degree arc) + center play/clock mark in crisp white
      const rx = x - cx;
      const ry = y - cy;
      const dist = Math.hypot(rx, ry);
      const ringR = size * 0.285;
      const ringThick = Math.max(2, size * 0.082);
      const angle = Math.atan2(ry, rx); // -PI..PI

      // Gap on bottom-right quadrant for modern gauge look
      const inGap = angle > 0.35 && angle < 1.2;
      if (!inGap) {
        const ringDist = Math.abs(dist - ringR) - ringThick / 2;
        if (ringDist < 1) {
          const cov = clamp(0.5 - ringDist, 0, 1);
          setPixel(x, y, 255, 255, 255, Math.round(cov * 245));
        }
      }

      // Forward arrow / lightning pivot inside gauge
      const nx = rx / size;
      const ny = ry / size;
      // Clean right-pointing play triangle centered slightly right
      const inTri =
        nx >= -0.075 &&
        nx <= 0.12 &&
        Math.abs(ny) <= (0.12 - nx) * 0.62;
      if (inTri) {
        setPixel(x, y, 255, 255, 255, 255);
      }

      // Optional bottom-right status dot (for tray icons)
      if (badgeRgb) {
        const bx = size * 0.76;
        const by = size * 0.76;
        const br = size * 0.2;
        const bd = Math.hypot(x - bx, y - by);
        if (bd < br + 2) {
          const borderCov = clamp(br + 2 - bd, 0, 1);
          setPixel(x, y, 255, 255, 255, Math.round(borderCov * 255));
        }
        if (bd < br) {
          const dotCov = clamp(br - bd + 0.5, 0, 1);
          setPixel(x, y, badgeRgb[0], badgeRgb[1], badgeRgb[2], Math.round(dotCov * 255));
        }
      }
    }
  }

  return encodePNG(size, size, rgba);
}

const primaryBlue = [31, 94, 255];

const png256 = drawAppIcon(256, primaryBlue);
const png64 = drawAppIcon(64, primaryBlue);
const png32 = drawAppIcon(32, primaryBlue);
const png16 = drawAppIcon(16, primaryBlue);

fs.writeFileSync(path.join(buildDir, 'icon.png'), png256);
fs.writeFileSync(
  path.join(buildDir, 'icon.ico'),
  encodeICO([
    { size: 256, png: png256 },
    { size: 64, png: png64 },
    { size: 32, png: png32 },
    { size: 16, png: png16 },
  ])
);

// Status tray icons (32x32 looks crisp on 100%-200% DPI Windows tray)
fs.writeFileSync(path.join(buildDir, 'tray-ready.png'), drawAppIcon(32, primaryBlue, [14, 159, 110]));
fs.writeFileSync(path.join(buildDir, 'tray-running.png'), drawAppIcon(32, [14, 159, 110], [255, 255, 255]));
fs.writeFileSync(path.join(buildDir, 'tray-waiting.png'), drawAppIcon(32, [217, 119, 6], [254, 243, 199]));
fs.writeFileSync(path.join(buildDir, 'tray-paused.png'), drawAppIcon(32, [100, 116, 139], [226, 232, 240]));

console.log('Generated icons in', buildDir);
