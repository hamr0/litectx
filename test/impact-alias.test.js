// Slice 5b integration tests — the barrel/path-alias anti-false-isolation mitigation (§7.2). A
// symbol reached only under a re-exported alias (renamed default export, renamed named export) is
// invisible to a name-only `rg -w` sweep and would read as a FALSE isolation. These pin that such
// a symbol resolves to its real callers, that attribution is SCOPED to consumers importing the
// alias FROM the barrel (an unrelated same-named symbol is never miscredited), and the unit-level
// specifier resolver behind the scoping.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteCtx } from "../src/index.js";
import { loadTsPaths, specResolvesTo } from "../src/tsalias.js";

// A TS app with a barrel (src/index.ts) reached via the `@lib` path alias. `drawWidget` is the
// DEFAULT export of widget.ts, renamed to `Widget` by the barrel — its own name appears nowhere
// outside its def. `compute` is a named export renamed to `calc`. decoy.ts defines an UNRELATED
// `Widget`; other.ts imports THAT one (not the barrel's) and calls it — the precision trap.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "litectx-alias-"));
  mkdirSync(join(root, "src"));
  const w = (p, lines) => writeFileSync(join(root, p), lines.join("\n") + "\n");

  w("tsconfig.json", ['{ "compilerOptions": { "baseUrl": ".", "paths": {', '  "@lib": ["./src/index.ts"], "@lib/*": ["./src/*"] } } }']);
  w("src/widget.ts", ["export default function drawWidget(n) {", "  return n > 0 ? n : 0;", "}"]);
  w("src/math.ts", ["export function compute(a) {", "  return a + 1;", "}"]);
  w("src/index.ts", ['export { default as Widget } from "./widget";', 'export { compute as calc } from "./math";']);
  w("src/app.ts", ['import { Widget } from "@lib";', 'import { calc } from "@lib";', "export function app() {", "  return Widget(calc(2));", "}"]);
  // decoy: an unrelated `Widget`, called LOCALLY — must NOT be credited to drawWidget.
  w("src/decoy.ts", ["export function Widget() {", '  return "decoy";', "}", "export function useDecoy() {", "  return Widget();", "}"]);
  // other: imports `Widget` from the DECOY, not the barrel — must NOT be credited to drawWidget.
  w("src/other.ts", ['import { Widget } from "./decoy";', "export function other() {", "  return Widget();", "}"]);
  return root;
}

async function withCtx(fn) {
  const root = fixture();
  const ctx = new LiteCtx({ root, include: [".ts"], dbPath: ":memory:" });
  await ctx.index();
  try {
    await fn(ctx);
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("a renamed DEFAULT export reached via barrel + path alias is not isolated (§7.2)", async () => {
  await withCtx(async (ctx) => {
    const r = await ctx.impact("drawWidget");
    assert.ok(r);
    assert.ok(r.refCount > 0, "name-only sweep finds 0; alias resolution lifts it above isolated");
    const callerPaths = r.callers.map((c) => c.path);
    assert.ok(callerPaths.includes("src/app.ts"), "app.ts calls it as Widget()");
    assert.ok(r.callers.some((c) => c.path === "src/app.ts" && c.alias === "Widget"), "attributed to the alias it travelled under");
    assert.deepEqual(r.importedBy, ["src/app.ts", "src/index.ts"], "the barrel and the file importing the alias from it; never the decoy importer");
  });
});

test("alias attribution is scoped — an unrelated same-named symbol is never miscredited", async () => {
  await withCtx(async (ctx) => {
    const r = await ctx.impact("drawWidget");
    assert.ok(r);
    const callerPaths = r.callers.map((c) => c.path);
    assert.ok(!callerPaths.includes("src/decoy.ts"), "decoy's LOCAL Widget() is not a caller of drawWidget");
    assert.ok(!callerPaths.includes("src/other.ts"), "other.ts imports Widget from decoy, NOT the barrel — excluded");
  });
});

test("a renamed NAMED export resolves its aliased caller", async () => {
  await withCtx(async (ctx) => {
    const r = await ctx.impact("compute");
    assert.ok(r);
    assert.ok(r.callers.some((c) => c.path === "src/app.ts" && c.alias === "calc"), "calc(2) in app.ts is a caller of compute");
  });
});

test("the rename is surfaced as a hedge — never a silent resolution", async () => {
  await withCtx(async (ctx) => {
    const r = await ctx.impact("drawWidget");
    assert.ok(r);
    assert.ok(r.hedges.some((h) => /re-exported alias/.test(h)), "blast radius via an alias is explained, not a mystery");
  });
});

test("specResolvesTo handles relative specifiers and tsconfig path aliases", () => {
  const tsPaths = { baseDir: "", entries: [
    { prefix: "@lib", suffix: "", wildcard: false, targets: ["./src/index.ts"] },
    { prefix: "@lib/", suffix: "", wildcard: true, targets: ["./src/*"] },
  ] };
  // relative, with extension + index resolution
  assert.equal(specResolvesTo("src/index.ts", "./widget", "src/widget.ts", tsPaths), true);
  assert.equal(specResolvesTo("src/app.ts", "./widget", "src/other.ts", tsPaths), false);
  // exact alias → barrel; wildcard alias → module
  assert.equal(specResolvesTo("src/app.ts", "@lib", "src/index.ts", tsPaths), true);
  assert.equal(specResolvesTo("src/app.ts", "@lib/math", "src/math.ts", tsPaths), true);
  // a bare external specifier resolves to nothing intra-repo
  assert.equal(specResolvesTo("src/app.ts", "react", "src/index.ts", null), false);
});

test("loadTsPaths returns null when there is no tsconfig (relative resolution still works)", () => {
  const root = mkdtempSync(join(tmpdir(), "litectx-nots-"));
  try {
    assert.equal(loadTsPaths(root), null);
    // with no alias map, a relative specifier still resolves; an alias one simply does not.
    assert.equal(specResolvesTo("src/index.ts", "./widget", "src/widget.ts", null), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Plain renames (no barrel): every construct that lets a call travel under another name.
async function withFiles(files, fn, links = {}) {
  const root = mkdtempSync(join(tmpdir(), "litectx-rename-"));
  for (const [p, lines] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), lines.join("\n") + "\n");
  }
  for (const [p, target] of Object.entries(links)) symlinkSync(target, join(root, p));
  const ctx = new LiteCtx({ root, include: [".js", ".py"], dbPath: ":memory:" });
  await ctx.index();
  try {
    await fn(ctx);
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const aliased = async (ctx, symbol) => {
  const r = await ctx.impact(symbol);
  assert.ok(r, symbol);
  return r.callers.filter((c) => c.alias).map((c) => `${c.path}:${c.line + 1} ${c.alias}`).sort();
};

test("JS: renamed import, default import, CJS rename and export-side renames keep their callers", async () => {
  await withFiles(
    {
      "lib.js": ["export function renamed() {}", "export default function defFn() {}", "export function viaCjs() {}"],
      "out.js": ["function internalName() {}", "function other() {}", "export { internalName as publicName };", "export default other;"],
      "cjs.js": ["function run() {}", "module.exports = run;"],
      "barrel.js": ['export { publicName as viaBarrel } from "./out.js";'],
      "use.js": ['import { renamed as r2 } from "./lib.js";', 'import myDefault from "./lib.js";', 'const { viaCjs: vc } = require("./lib.js");', "r2();", "myDefault();", "vc();"],
      "use2.js": ['import { publicName } from "./out.js";', 'import whatever from "./out.js";', "publicName();", "whatever();"],
      "ns.js": ['import * as ns from "./out.js";', "ns.publicName();"],
      "use3.js": ['import { viaBarrel } from "./barrel.js";', 'const go = require("./cjs.js");', "viaBarrel();", "go();"],
      // an unrelated default under the same local name is not a caller
      "decoy.js": ["export default function nope() {}"],
      "use4.js": ['import myDefault from "./decoy.js";', "myDefault();"],
    },
    async (ctx) => {
      assert.deepEqual(await aliased(ctx, "renamed"), ["use.js:4 r2"]);
      assert.deepEqual(await aliased(ctx, "defFn"), ["use.js:5 myDefault"]);
      assert.deepEqual(await aliased(ctx, "viaCjs"), ["use.js:6 vc"]);
      assert.deepEqual(await aliased(ctx, "internalName"), ["ns.js:2 publicName", "use2.js:3 publicName", "use3.js:3 viaBarrel"]);
      assert.deepEqual(await aliased(ctx, "other"), ["use2.js:4 whatever"]);
      assert.deepEqual(await aliased(ctx, "run"), ["use3.js:4 go"]);
      const r = await ctx.impact("renamed");
      assert.deepEqual(r?.importedBy, ["use.js"]);
      assert.equal(r?.confirmed, 1);
    }
  );
});

test("JS: `require(m).f` under a new name keeps its callers, as `{ f: g }` does; a deeper chain is no rename", async () => {
  await withFiles(
    {
      "lib.js": ["function member() {}", "function awaited() {}", "function same() {}", "function bare() {}", "function deep() {}", "module.exports = { member, awaited, same, deep };"],
      "use.js": ['const m = require("./lib.js").member;', 'const same = require("./lib.js").same;', 'const b = require("@pkg/lib").bare;', 'const d = require("./lib.js").a.deep;', "m();", "same();", "b();", "d();"],
      "use2.js": ["async function go() {", '  const w = (await import("./lib.js")).awaited;', "  w();", "}"],
    },
    async (ctx) => {
      assert.deepEqual(await aliased(ctx, "member"), ["use.js:5 m"]);
      assert.deepEqual(await aliased(ctx, "awaited"), ["use2.js:3 w"]);
      assert.deepEqual(await aliased(ctx, "bare"), ["use.js:7 b"]);
      assert.deepEqual(await aliased(ctx, "deep"), []);
      const r = await ctx.impact("same");
      assert.equal(r?.confirmed, 1);
      assert.deepEqual(r?.importedBy, ["use.js"]);
    }
  );
});

test("Python: `import f as g` (also inside a same-named wrapper) and an `__init__` alias keep their callers", async () => {
  await withFiles(
    {
      "pkg/impl.py": ["def aliased():", "    return 1", "", "def via_init():", "    return 2", "", "def wrapped():", "    return 3"],
      "pkg/__init__.py": ["from .impl import via_init as public_name"],
      "use.py": ["from pkg.impl import aliased as al", "from pkg import public_name", "import pkg", "al()", "public_name()", "pkg.public_name()"],
      "wrap.py": ["def wrapped():", "    from pkg.impl import wrapped as inner", "    return inner()"],
    },
    async (ctx) => {
      assert.deepEqual(await aliased(ctx, "aliased"), ["use.py:4 al"]);
      assert.deepEqual(await aliased(ctx, "via_init"), ["use.py:5 public_name", "use.py:6 public_name"]);
      assert.deepEqual(await aliased(ctx, "wrapped"), ["wrap.py:3 inner"]);
    }
  );
});

test("a symlinked copy of a caller does not count its aliased call twice", async () => {
  await withFiles(
    { "lib.js": ["export function renamed() {}"], "use.js": ['import { renamed as r2 } from "./lib.js";', "r2();"] },
    async (ctx) => assert.deepEqual(await aliased(ctx, "renamed"), ["use.js:2 r2"]),
    { "link.js": "use.js" }
  );
});
