#!/usr/bin/env node
// Keep src-tauri/target from growing without bound. Cargo never deletes
// anything there, and a long-lived checkout reached 99 GB. Two passes:
//
// 1. Old builds. Every rustc update, Cargo.lock bump or feature change
//    builds each affected crate again under a new hash and keeps the old
//    copy (deps/<crate>-<hash>.*, build/<pkg>-<hash>, .fingerprint/
//    <pkg>-<hash>). Cargo reads a unit's .fingerprint files on every build
//    that uses it, so their access time says when a build last needed it.
//    A unit no build has read for TERMIC_TARGET_STALE_DAYS (default 14) is
//    dropped with its outputs; if some rare build still wants it, that build
//    compiles it again. Skipped where the disk does not record access times.
// 2. The incremental compile cache, capped per profile at
//    TERMIC_INCREMENTAL_CAP_GB (default 8): every configuration (build,
//    check, test, the e2e feature) keeps its own copy of each crate's cache.
//
// Run from `make dev`, `make e2e`, `make build` and `make local-beta`, and on its
// own as `make prune`. Self-check: `node scripts/prune-target.mjs --self-test`.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DAY = 24 * 3600 * 1000;
const gb = (n) => (n / 1024 ** 3).toFixed(1);

function size(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const name of fs.readdirSync(p)) total += size(path.join(p, name));
  return total;
}

function dirs(p) {
  try { return fs.readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(p, e.name)); }
  catch { return []; }
}

/** Every directory holding a `.fingerprint` (a profile: debug, release, <triple>/release...), sidecar targets included. */
function profiles(root, depth = 0, out = []) {
  if (depth > 3) return out;
  if (fs.existsSync(path.join(root, ".fingerprint"))) out.push(root);
  for (const d of dirs(root)) {
    if (!["deps", "build", ".fingerprint", "incremental", "bundle"].includes(path.basename(d))) profiles(d, depth + 1, out);
  }
  return out;
}

/** Whether reading a file updates its access time on this disk (noatime mounts do not). */
function atimeWorks(dir) {
  const probe = path.join(dir, `.atime-probe-${process.pid}`);
  try {
    fs.writeFileSync(probe, "x");
    const old = new Date(Date.now() - 30 * DAY);
    fs.utimesSync(probe, old, old);
    fs.readFileSync(probe);
    return fs.statSync(probe).atimeMs > old.getTime() + DAY;
  } catch { return false; }
  finally { fs.rmSync(probe, { force: true }); }
}

/** Drop units of `profile` whose fingerprint no build has read since `cutoff`. Returns bytes freed. */
export function sweepStale(profile, cutoff) {
  const fp = path.join(profile, ".fingerprint");
  const stale = [];
  for (const unit of dirs(fp)) {
    const files = fs.readdirSync(unit).map((f) => fs.statSync(path.join(unit, f)));
    const last = Math.max(0, ...files.map((s) => Math.max(s.atimeMs, s.mtimeMs)));
    if (last < cutoff) stale.push(path.basename(unit));
  }
  if (!stale.length) return 0;
  // A unit's hash also names its outputs: deps/lib<crate>-<hash>.rlib,
  // deps/<bin>-<hash>, build/<pkg>-<hash>/...
  const hashes = new Set(stale.map((u) => u.slice(u.lastIndexOf("-") + 1)));
  const ofStale = (name) => { const m = /-([0-9a-f]{16})(\.|$)/.exec(name); return m && hashes.has(m[1]); };
  let freed = 0;
  const drop = (p) => { freed += size(p); fs.rmSync(p, { recursive: true, force: true }); };
  for (const u of stale) drop(path.join(fp, u));
  for (const sub of ["deps", "build"]) {
    let names = [];
    try { names = fs.readdirSync(path.join(profile, sub)); } catch { /* none yet */ }
    for (const n of names) if (ofStale(n)) drop(path.join(profile, sub, n));
  }
  return freed;
}

function capIncremental(profile, capBytes) {
  const dir = path.join(profile, "incremental");
  const bytes = size(dir);
  if (bytes <= capBytes) return;
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`prune-target: dropped ${path.relative(process.cwd(), dir)} (${gb(bytes)} GB, cap ${gb(capBytes)} GB)`);
}

function selfTest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prune-target-"));
  const hOld = "0123456789abcdef", hNew = "fedcba9876543210";
  const old = new Date(Date.now() - 30 * DAY);
  for (const [h, t] of [[hOld, old], [hNew, new Date()]]) {
    const unit = path.join(root, ".fingerprint", `termic-${h}`);
    fs.mkdirSync(unit, { recursive: true });
    fs.writeFileSync(path.join(unit, "lib-termic"), "x");
    fs.utimesSync(path.join(unit, "lib-termic"), t, t);
    fs.mkdirSync(path.join(root, "deps"), { recursive: true });
    fs.writeFileSync(path.join(root, "deps", `libtermic-${h}.rlib`), "x");
    fs.writeFileSync(path.join(root, "deps", `termic-${h}`), "x");
    fs.mkdirSync(path.join(root, "build", `termic-${h}`), { recursive: true });
  }
  fs.writeFileSync(path.join(root, "deps", "termic"), "x"); // the copied-out binary: no hash, kept
  sweepStale(root, Date.now() - 14 * DAY);
  const left = ["deps", "build", ".fingerprint"].flatMap((d) => fs.readdirSync(path.join(root, d))).sort();
  fs.rmSync(root, { recursive: true, force: true });
  const want = [`libtermic-${hNew}.rlib`, "termic", `termic-${hNew}`, `termic-${hNew}`, `termic-${hNew}`].sort();
  if (JSON.stringify(left) !== JSON.stringify(want)) { console.error("prune-target self-test FAILED:", left); process.exit(1); }
  console.log("prune-target self-test ok");
}

if (process.argv.includes("--self-test")) selfTest();
else {
  const target = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "target");
  const capBytes = Number(process.env.TERMIC_INCREMENTAL_CAP_GB ?? 8) * 1024 ** 3;
  const days = Number(process.env.TERMIC_TARGET_STALE_DAYS ?? 14);
  const all = profiles(target);
  if (all.length && atimeWorks(target)) {
    let freed = 0;
    for (const p of all) freed += sweepStale(p, Date.now() - days * DAY);
    if (freed > 0) console.log(`prune-target: dropped builds unused for ${days} days (${gb(freed)} GB)`);
  }
  for (const p of all) capIncremental(p, capBytes);
}
