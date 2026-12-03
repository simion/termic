#!/usr/bin/env node
// pack-ico.mjs: write a Windows .ico from PNG files (PNG-compressed entries,
// supported since Windows Vista). No dependencies.
//
//   node scripts/pack-ico.mjs out.ico 16.png 24.png 32.png 48.png 64.png 256.png
//
// Each PNG's size is read from its IHDR chunk, so pass them in any order.
import { readFileSync, writeFileSync } from "node:fs";

const [out, ...inputs] = process.argv.slice(2);
if (!out || inputs.length === 0) {
  console.error("usage: pack-ico.mjs out.ico a.png [b.png ...]");
  process.exit(1);
}
const pngs = inputs
  .map((p) => {
    const buf = readFileSync(p);
    if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error(`${p}: not a PNG`);
    return { buf, w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  })
  .sort((a, b) => a.w - b.w);

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(pngs.length, 4);

const dir = Buffer.alloc(16 * pngs.length);
let offset = 6 + dir.length;
pngs.forEach(({ buf, w, h }, i) => {
  const o = i * 16;
  dir.writeUInt8(w >= 256 ? 0 : w, o); // 0 means 256
  dir.writeUInt8(h >= 256 ? 0 : h, o + 1);
  dir.writeUInt8(0, o + 2); // palette
  dir.writeUInt8(0, o + 3); // reserved
  dir.writeUInt16LE(1, o + 4); // colour planes
  dir.writeUInt16LE(32, o + 6); // bits per pixel
  dir.writeUInt32LE(buf.length, o + 8);
  dir.writeUInt32LE(offset, o + 12);
  offset += buf.length;
});

writeFileSync(out, Buffer.concat([header, dir, ...pngs.map((p) => p.buf)]));
console.log(`  ${out}: ${pngs.map((p) => p.w).join(", ")}`);
