#!/usr/bin/env node
// Write one version into every file that carries the app's: package.json
// (+ lock), src-tauri/Cargo.toml and src-tauri/tauri.conf.json.
//
// release.sh calls it to bump. release.yml calls it with the tag's version
// before every build: a Stable promoted from a beta is the beta's commit,
// whose files still say `X.Y.Z-beta`, and the tag is what it ships as. For
// any other tag the files already match and nothing changes.
//
//   node scripts/stamp-version.mjs 2.6.4
import { readFileSync, writeFileSync } from "node:fs";

const v = process.argv[2];
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(v ?? "")) {
  console.error(`usage: stamp-version.mjs <x.y.z[-pre]> (got ${v})`);
  process.exit(1);
}
const json = (f, edit) => {
  const j = JSON.parse(readFileSync(f, "utf8"));
  edit(j);
  writeFileSync(f, JSON.stringify(j, null, 2) + "\n");
};
json("package.json", j => { j.version = v; });
json("package-lock.json", j => { j.version = v; if (j.packages?.[""]) j.packages[""].version = v; });
json("src-tauri/tauri.conf.json", j => { j.version = v; });
const cargo = "src-tauri/Cargo.toml";
writeFileSync(cargo, readFileSync(cargo, "utf8").replace(/^version = ".*"$/m, `version = "${v}"`));
console.log(`version ${v}`);
