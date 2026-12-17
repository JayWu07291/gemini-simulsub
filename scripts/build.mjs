/**
 * Bundles the Chrome MV3 extension into dist/ using esbuild and generates minimal crisp PNG icons.
 */

import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import * as esbuild from "esbuild";

const distDir = path.resolve("dist");
rmSync(distDir, { recursive: true, force: true });
mkdirSync(path.join(distDir, "icons"), { recursive: true });

// Minimal pure-JS RGBA -> PNG encoder for clean extension icons (no external binary deps)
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
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function generateIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const rCorner = size * 0.22;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter type 0
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      // Rounded square mask
      const dx = Math.max(rCorner - x, 0, x - (size - 1 - rCorner));
      const dy = Math.max(rCorner - y, 0, y - (size - 1 - rCorner));
      const inside = dx * dx + dy * dy <= rCorner * rCorner;
      if (!inside) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // Deep indigo-blue gradient background
      const t = (x + y) / (2 * size);
      let r = Math.round(22 + t * 24);
      let g = Math.round(45 + t * 65);
      let b = Math.round(135 + t * 105);

      // Two crisp white subtitle bars inside the icon
      const nx = x / size;
      const ny = y / size;
      const topBar = ny >= 0.36 && ny <= 0.48 && nx >= 0.18 && nx <= 0.82;
      const bottomBar = ny >= 0.58 && ny <= 0.72 && nx >= 0.18 && nx <= 0.68;
      if (topBar) {
        r = 186;
        g = 230;
        b = 253;
      } else if (bottomBar) {
        r = 255;
        g = 255;
        b = 255;
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const size of [16, 48, 128]) {
  writeFileSync(path.join(distDir, "icons", `icon${size}.png`), generateIconPng(size));
}

const commonOptions = {
  bundle: true,
  minify: false,
  sourcemap: true,
  target: "chrome120",
};

await Promise.all([
  esbuild.build({
    ...commonOptions,
    entryPoints: ["src/extension/service-worker.ts"],
    outfile: path.join(distDir, "service-worker.js"),
    format: "esm",
  }),
  esbuild.build({
    ...commonOptions,
    entryPoints: ["src/extension/offscreen.ts"],
    outfile: path.join(distDir, "offscreen.js"),
    format: "esm",
  }),
  esbuild.build({
    ...commonOptions,
    entryPoints: ["src/extension/audio-worklet.ts"],
    outfile: path.join(distDir, "audio-worklet.js"),
    format: "iife",
  }),
  esbuild.build({
    ...commonOptions,
    entryPoints: ["src/extension/overlay.ts"],
    outfile: path.join(distDir, "overlay.js"),
    format: "iife",
  }),
  esbuild.build({
    ...commonOptions,
    entryPoints: ["src/extension/popup.ts"],
    outfile: path.join(distDir, "popup.js"),
    format: "esm",
  }),
]);

for (const file of ["manifest.json", "popup.html", "offscreen.html"]) {
  copyFileSync(path.resolve("src/extension", file), path.join(distDir, file));
}

console.log(`Built unpacked Chrome MV3 extension into ${distDir}`);
