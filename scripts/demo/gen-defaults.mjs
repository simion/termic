// Builds src/demo/generated/defaults.json: for every `invoke<T>("cmd")` in src/,
// a minimal value of T (empty arrays, "", 0, false, null for nullable,
// required object fields only). The browser demo answers any command it has
// no showcase handler for (src/demo/mockIpc.ts) from this file, so a new
// command or a changed return type reaches the demo by rerunning it:
//
//   node scripts/demo/gen-defaults.mjs          write the file
//   node scripts/demo/gen-defaults.mjs --check  exit 1 if it is stale
//
// `npm run demo:build` runs the writer first; src/demo/defaults.test.ts runs
// the check, so a PR that adds a command without regenerating goes red.
import ts from "typescript";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const outFile = path.join(root, "src/demo/generated/defaults.json");

export function generate() {
  const cfg = ts.getParsedCommandLineOfConfigFile(path.join(root, "tsconfig.app.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
  const files = cfg.fileNames.filter(f => !/\.test\.|\/test-utils\/|\/demo\//.test(f));
  const program = ts.createProgram(files, cfg.options);
  const checker = program.getTypeChecker();
  const F = ts.TypeFlags;

  function value(t, depth = 0, seen = new Set()) {
    if (depth > 6 || seen.has(t)) return null;
    if (t.flags & (F.Any | F.Unknown | F.Void | F.Undefined | F.Null | F.Never)) return null;
    if (t.flags & F.StringLiteral) return t.value;
    if (t.flags & F.NumberLiteral) return t.value;
    if (t.flags & F.BooleanLiteral) return t.intrinsicName === "true";
    if (t.flags & F.StringLike) return "";
    if (t.flags & F.NumberLike) return 0;
    if (t.flags & F.BooleanLike) return false;
    if (t.isUnion()) {
      const parts = t.types;
      if (parts.some(p => p.flags & (F.Null | F.Undefined))) return null;
      if (parts.every(p => p.flags & F.BooleanLiteral)) return false;
      return value(parts[0], depth + 1, seen);
    }
    if (checker.isArrayType(t) || checker.isTupleType(t)) {
      if (checker.isTupleType(t)) return checker.getTypeArguments(t).map(a => value(a, depth + 1, seen));
      return [];
    }
    if (t.flags & F.Object) {
      const s2 = new Set(seen); s2.add(t);
      if (checker.getIndexInfosOfType(t).length && !t.getProperties().length) return {};
      const o = {};
      for (const p of t.getProperties()) {
        if (p.flags & ts.SymbolFlags.Optional) continue;
        const decl = p.valueDeclaration ?? p.declarations?.[0];
        if (!decl) continue;
        const pt = checker.getTypeOfSymbolAtLocation(p, decl);
        if (pt.getCallSignatures().length) continue;
        o[p.name] = value(pt, depth + 1, s2);
      }
      return o;
    }
    return null;
  }

  const out = {};
  for (const sf of program.getSourceFiles()) {
    if (!files.includes(sf.fileName)) continue;
    ts.forEachChild(sf, function visit(n) {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "invoke" && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) {
        const cmd = n.arguments[0].text;
        const promised = checker.getTypeAtLocation(n);
        const inner = checker.getPromisedTypeOfPromise(promised) ?? promised;
        const v = value(inner);
        if (!(cmd in out) || out[cmd] === null) out[cmd] = v;
      }
      ts.forEachChild(n, visit);
    });
  }
  return JSON.stringify(Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b))), null, 1) + "\n";
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const json = generate();
  if (process.argv.includes("--check")) {
    const cur = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
    if (cur !== json) { console.error("src/demo/generated/defaults.json is stale: run node scripts/demo/gen-defaults.mjs"); process.exit(1); }
    console.log("demo defaults up to date");
  } else {
    fs.writeFileSync(outFile, json);
    console.log(`${Object.keys(JSON.parse(json)).length} commands`);
  }
}
