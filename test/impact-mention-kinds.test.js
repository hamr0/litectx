// impact() explains the mentions it counts but could not confirm as calls (src/mentions.js): ONE
// hedge, by syntactic kind — also when other callers WERE confirmed (previously silent). Comment,
// docstring, string-text and docs mentions are noise: shown, but left out of refCount / risk (§7.2).

import { callSitesAndMentions } from "../src/chunker.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteCtx } from "../src/index.js";

async function impactOf(files, symbol) {
  const root = mkdtempSync(join(tmpdir(), "litectx-kinds-"));
  for (const [name, lines] of Object.entries(files)) writeFileSync(join(root, name), lines.join("\n") + "\n");
  const ctx = new LiteCtx({ root, dbPath: ":memory:" });
  await ctx.index();
  try {
    return await ctx.impact(symbol);
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const LIB = ["export function target() {", "  return 1;", "}"];
const hedgeOf = (r) => r.hedges.find((h) => /couldn't be confirmed as calls|import\/export mention/.test(h));
const zeroHedgeOf = (r) => r.hedges.find((h) => /NOT a confirmed isolation/.test(h));

test("unconfirmed mentions are explained by kind even when callers WERE confirmed (import / value / string key)", async () => {
  const r = await impactOf(
    {
      "lib.js": LIB,
      "use.js": [
        'import { target } from "./lib.js";', // import
        "export function run() {",
        "  return target();", // confirmed call
        "}",
        "export function wire(register) {",
        "  register(target);", // value_ref: handed over as a callback
        '  return { handlers: { "target": 1 } };', // string_key: whole-literal key
        "}",
      ],
    },
    "target"
  );
  assert.ok(r);
  assert.equal(r.confirmed, 1);
  assert.equal(r.mentions, 4, "import + call + callback + string key");
  const h = hedgeOf(r);
  assert.ok(h, `a hedge must explain the unconfirmed mentions; got ${JSON.stringify(r.hedges)}`);
  assert.match(h, /2 mention\(s\) couldn't be confirmed as calls/);
  assert.match(h, /1 passed as a value/);
  assert.match(h, /plus 1 import\/export mention/);
  assert.match(h, /1 string key/);
});

test("comment / string-text noise is summarised, and alone it does NOT hedge beside confirmed callers", async () => {
  const files = {
    "lib.js": LIB,
    "use.js": [
      "export function run() {",
      "  return target();", // confirmed
      "}",
      "// target was renamed once",
      'export const msg = "calling target now";',
      "export const re = /target/;",
      "export const t = `target ${run()}`;",
    ],
  };
  const quiet = await impactOf(files, "target");
  assert.equal(quiet.confirmed, 1);
  assert.equal(quiet.mentions, 5);
  assert.equal(hedgeOf(quiet), undefined, "only comments/strings/regex/template text beside a confirmed caller: nothing actionable");
  assert.equal(quiet.codeMentions, 1);
  // what was left out is still said, in one short line
  assert.deepEqual(quiet.hedges.filter((x) => /not counted/.test(x)), ["(not counted: 4 in comments/strings)"]);
  // …but with nothing confirmed the same noise is hedged (never a silent verdict)
  const lonely = await impactOf({ ...files, "use.js": files["use.js"].filter((l) => !l.includes("return target()")) }, "target");
  assert.equal(lonely.confirmed, 0);
  assert.equal(lonely.refCount, 0);
  const h = zeroHedgeOf(lonely);
  assert.ok(h, "noise-only symbol is still hedged");
  assert.match(h, /no code references; 4 mention\(s\) only in comments\/docs \(not counted: 4 in comments\/strings\)/);
});

test("CJS `const { X } = require(…)` is an import, not an unknown", async () => {
  const r = await impactOf(
    { "lib.js": LIB, "use.js": ['const { target } = require("./lib.js");', "module.exports = { go: () => 1 };"] },
    "target"
  );
  assert.ok(r);
  const h = hedgeOf(r);
  assert.match(h, /^1 import\/export mention/);
  assert.doesNotMatch(h, /other|confirmed/);
});

test("actionable kinds are all counted: refCount is every code mention, not just confirmed calls", async () => {
  const r = await impactOf(
    { "lib.js": LIB, "use.js": ["register(target);", "register(target);", "register(target);"] },
    "target"
  );
  assert.equal(r.confirmed, 0);
  assert.equal(r.mentions, 3);
  assert.equal(r.refCount, 3);
  assert.equal(r.risk, "medium");
});

test("mentions in .md docs are labelled as docs — never 'not classified' / confirm cap — and don't hedge beside callers", async () => {
  const code = {
    "lib.js": LIB,
    "use.js": ["export function run() {", "  return target();", "}"],
    "README.md": ["Call `target` first.", "", "The target function is documented here."],
  };
  const quiet = await impactOf(code, "target");
  assert.equal(quiet.confirmed, 1);
  assert.equal(quiet.mentions, 3, "1 call + 2 doc lines");
  assert.equal(quiet.codeMentions, 1, "docs lines not counted");
  assert.equal(hedgeOf(quiet), undefined, "docs mentions beside a confirmed caller are noise");
  // nothing confirmed: the hedge fires and says docs, not the cap
  const lonely = await impactOf({ ...code, "use.js": ["export const x = 1;"] }, "target");
  assert.equal(lonely.confirmed, 0);
  assert.equal(lonely.refCount, 0);
  const h = zeroHedgeOf(lonely);
  assert.ok(h, "never a silent verdict");
  assert.match(h, /2 in docs \(\.md\)/);
  assert.doesNotMatch(h, /not classified|confirm cap/);
});

test("CommonJS export lines and `export default name` are exports, not values passed around", async () => {
  const forms = {
    "module.exports = { target, other };": 1,
    "module.exports = { go: target };": 1,
    "module.exports = target;": 1,
    "module.exports.target = target;": 2,
    "exports.target = target;": 2,
    "exports.go = target;": 1,
    "export default target;": 1,
    "export default { target };": 1,
    "export { target };": 1,
  };
  for (const [line, n] of Object.entries(forms)) {
    const r = await impactOf({ "lib.js": LIB, "use.js": [line] }, "target");
    const h = hedgeOf(r);
    assert.match(h, new RegExp(`^${n} import/export mention`), `${line} → ${h}`);
  }
  // a plain object / argument is still a value
  const r = await impactOf({ "lib.js": LIB, "use.js": ["register({ target });", "const t = { go: target };"] }, "target");
  assert.match(hedgeOf(r), /2 passed as a value/);
});

// inheritedBlocker shape: one real call, plus a name that prose keeps repeating
const BUSY = {
  "lib.js": LIB,
  "use.js": ['import { target } from "./lib.js";', "export function run() {", "  return target();", "}", "// target a", "// target b", "/* target c */", 'export const m = "see target here";'],
  "NOTES.md": Array.from({ length: 8 }, (_, i) => `target note ${i}`),
};

test("comments, strings and docs are shown but not counted: 1 caller reads low, not high", async () => {
  const r = await impactOf(BUSY, "target");
  assert.equal(r.mentions, 14, "all hits stay on `mentions`");
  assert.equal(r.codeMentions, 2, "import + call");
  assert.equal(r.refCount, 2);
  assert.equal(r.risk, "low");
  assert.match(hedgeOf(r), /^1 import\/export mention\(s\), not calls — counted in the risk .*\(not counted: 4 in comments\/strings, 8 in docs \(\.md\)\)$/);
});

test("a whole-literal string key still counts", async () => {
  const r = await impactOf({ "lib.js": LIB, "use.js": ['run["target"]();', 'on("target", 1);', 'on("target", 2);'] }, "target");
  assert.equal(r.codeMentions, 3);
  assert.equal(r.refCount, 3);
  assert.equal(r.risk, "medium");
});

test("zero code references with only docs/comment mentions is hedged, never a silent isolation", async () => {
  const r = await impactOf({ "lib.js": ["function target() {", "  return 1;", "}"], "a.js": ["// target"], "README.md": ["target", "target", "target"] }, "target");
  assert.equal(r.refCount, 0);
  assert.equal(r.confirmed, 0);
  assert.equal(r.risk, "low");
  assert.equal(r.mentions, 4);
  assert.match(zeroHedgeOf(r), /^no code references; 4 mention\(s\) only in comments\/docs \(not counted: 1 in comments\/strings, 3 in docs \(\.md\)\) — review candidate, NOT a confirmed isolation \(§7\.2\)$/);
});

test("an exported symbol whose only mentions are noise still gets the public-name hedge", async () => {
  const r = await impactOf({ "lib.js": LIB, "README.md": ["target"] }, "target");
  assert.ok(r.hedges.some((h) => /exported \/ public name/.test(h)));
});

test("mentions past the confirm cap stay counted; docs files don't use up the cap", async () => {
  const files = { "lib.js": LIB };
  for (let i = 100; i < 405; i++) files[`c${i}.js`] = ["// target"];
  for (let i = 0; i < 5; i++) files[`a${i}.md`] = ["target"];
  const r = await impactOf(files, "target");
  assert.equal(r.mentions, 310);
  assert.equal(r.codeMentions, 5, "300 comments parsed and dropped, 5 past the cap counted; docs never counted");
  assert.match(hedgeOf(r), /5 not classified/);
  assert.ok(r.hedges.some((h) => /capped at 300 files \(305 code files mention it\)/.test(h)));
});

test("a name joined into a path, or written as a call, inside a string counts; prose does not", async () => {
  const r = await impactOf(
    {
      "lib.py": ["def target():", "    return 1"],
      "t.py": ["def run(patch):", '    patch("pkg.lib.target")', '    patch("pkg.lib:target")', '    go("/x/target")', '    log("now target is done")'],
      "ui.js": ['export const html = `<button onclick="target()">go</button>`;', 'export const id = "#target";'],
    },
    "target"
  );
  assert.ok(r);
  assert.equal(r.mentions, 6);
  assert.equal(r.codeMentions, 5, "all but the prose line");
  assert.equal(r.risk, "medium");
});

test("a grammar-less file type from a custom include is counted; only prose extensions are docs", async () => {
  const root = mkdtempSync(join(tmpdir(), "litectx-ext-"));
  writeFileSync(join(root, "util.js"), "export function target() {\n  return 1;\n}\n");
  writeFileSync(join(root, "App.vue"), "<script>\ntarget(); target(); target();\n</script>\n");
  writeFileSync(join(root, "notes.md"), "target target\n");
  const ctx = new LiteCtx({ root, dbPath: ":memory:", include: [".js", ".vue", ".md"] });
  try {
    await ctx.index();
    const r = await ctx.impact("target");
    assert.equal(r.mentions, 5);
    assert.equal(r.codeMentions, 3, ".vue counts, .md does not");
    assert.equal(r.risk, "medium");
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a name in a JSDoc {type} expression is a type reference; JSDoc prose stays noise", async () => {
  const body = `/**
 * Widget prose, {@link Widget} and @see {@link Widget}; import("./Widget.js") in prose.
 * @param {Widget} a a Widget
 * @returns {Promise<Widget[]>}
 * @typedef {{ w: {n: number},
 *   v: import("./Widget.js").Widget }} Pair
 * @type {"Widget"}
 */
/* {Widget} @type {Widget} */
// @type {Widget}
`;
  const positions = [...body.matchAll(/Widget/g)].map((m) => {
    const before = body.slice(0, m.index).split("\n");
    return { row: before.length - 1, col: before[before.length - 1].length };
  });
  for (const format of ["js", "ts"]) {
    const r = await callSitesAndMentions(format, body, "Widget", positions);
    assert.deepEqual(r.kinds, { type_ref: 3, comment: positions.length - 3 });
  }
});

test("a Python forward-ref annotation string counts; prose with commas or brackets does not", async () => {
  const r = await impactOf(
    {
      "lib.py": ["class Foo:", "    pass"],
      "use.py": [
        'def a(x: "list[Foo]") -> "Foo": ...',
        'def b(x: "Optional[Foo]"): ...',
        'def c(x: "Foo | None"): ...',
        'def d(x: "dict[str, Foo]"): ...',
        'def e(x: "Tuple[Foo, ...]"): ...',
        'log("Hello, Foo")',
        'log("[server] Foo started")',
        'log("use Foo | grep")',
      ],
    },
    "Foo"
  );
  assert.ok(r);
  assert.equal(r.mentions, 9, "8 lines, `a` naming it twice");
  assert.equal(r.codeMentions, 6, "the six annotations; the three log lines are prose");
  assert.equal(r.risk, "medium");
});

test("an inline require() specifier is a use of the module: app.use(require(\"./auth\")) counts (§7.2)", async () => {
  const use = (p) => [`const app = require("express")();`, `app.use(require("${p}"));`];
  const r = await impactOf(
    { "auth.js": ["module.exports = function auth(q, s, next) {", "  next();", "};"], "a.js": use("./auth"), "b.js": use("./auth"), "c.js": use("./auth") },
    "auth"
  );
  assert.equal(r.refCount, 3, JSON.stringify(r.hedges));
  assert.equal(r.risk, "medium");
  assert.deepEqual(r.importedBy, ["a.js", "b.js", "c.js"]);
});

test("a lazy import() specifier counts; a specifier whose binding already carries the name does not double count", async () => {
  const lib = ["export default function Panel() {", "  return 1;", "}"];
  const lazy = await impactOf({ "Panel.js": lib, "app.js": ['import React from "react";', 'export const View = React.lazy(() => import("./Panel"));'] }, "Panel");
  assert.equal(lazy.refCount, 1, JSON.stringify(lazy.hedges));
  const bound = await impactOf({ "Panel.js": lib, "app.js": ['const Panel = require("./Panel");', "module.exports = 1;"] }, "Panel");
  assert.equal(bound.refCount, 1, "the binding, not also the file path");
});

test("a specifier is not counted again when its assignment writes the name, in any left-side form", async () => {
  const lib = ["module.exports = { auth: function auth() {} };"];
  const forms = [
    'const { auth } = require("./auth");',
    'const { auth: a } = require("./auth");',
    'const auth = require("./auth");',
    'auth = require("./auth");',
    '({ auth } = require("./auth"));',
    'const { auth } = await import("./auth");',
    'const { other } = require("./auth");', // does not write the name: the specifier is the use
  ];
  for (const line of forms) {
    const r = await impactOf({ "auth.js": lib, "a.js": [line] }, "auth");
    assert.equal(r.refCount, 1, `${line} ${JSON.stringify(r.hedges)}`);
    assert.deepEqual(r.importedBy, ["a.js"], line);
  }
});
