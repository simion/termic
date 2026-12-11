#!/usr/bin/env node
// Exit 0 when version A is newer than B (or B is empty), 1 otherwise.
// Semver order: 2.6.4 < 2.6.5-beta < 2.6.5. release.yml uses it to decide
// whether a Stable release also becomes the Beta channel's newest.
//
//   node scripts/version-newer.mjs 2.6.5 2.6.5-beta   # exit 0
export function newer(a, b) {
  if (!b) return true;
  const parse = v => { const [core, pre = ""] = v.split("-", 2); return [...core.split(".").map(Number), pre]; };
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  // Same numbers: a release is above its prerelease.
  if (!x[3] !== !y[3]) return !x[3];
  return x[3] > y[3];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(newer(process.argv[2], process.argv[3]) ? 0 : 1);
}
