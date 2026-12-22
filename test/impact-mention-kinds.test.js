// impact() explains the mentions it counts but could not confirm as calls (src/mentions.js): ONE
// hedge, by syntactic kind — also when other callers WERE confirmed (previously silent). Explanatory
// only: refCount / risk / mentions are never changed by it (over-count stays, §7.2).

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
const hedgeOf = (r) => r.hedges.find((h) => /couldn't be confirmed as calls/.test(h));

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
  assert.match(h, /3 mention\(s\) couldn't be confirmed as calls/);
  assert.match(h, /1 passed as a value/);
  assert.match(h, /1 import/);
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
  // …but with nothing confirmed the same noise is hedged (the old confirmed===0 semantics, never silent)
  const lonely = await impactOf({ ...files, "use.js": files["use.js"].filter((l) => !l.includes("return target()")) }, "target");
  assert.equal(lonely.confirmed, 0);
  const h = hedgeOf(lonely);
  assert.ok(h, "mentions with zero confirmed callers are still hedged");
  assert.match(h, /all 4 in comments\/strings/);
});

test("CJS `const { X } = require(…)` is an import, not an unknown", async () => {
  const r = await impactOf(
    { "lib.js": LIB, "use.js": ['const { target } = require("./lib.js");', "module.exports = { go: () => 1 };"] },
    "target"
  );
  assert.ok(r);
  const h = hedgeOf(r);
  assert.match(h, /1 import/);
  assert.doesNotMatch(h, /other/);
});

test("kinds never change the over-count: refCount / risk / mentions are exactly max(confirmed, mentions)", async () => {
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
  assert.equal(quiet.mentions, 3, "1 call + 2 doc lines still counted (over-count stays)");
  assert.equal(hedgeOf(quiet), undefined, "docs mentions beside a confirmed caller are noise");
  // nothing confirmed: the hedge fires and says docs, not the cap
  const lonely = await impactOf({ ...code, "use.js": ["export const x = 1;"] }, "target");
  assert.equal(lonely.confirmed, 0);
  const h = hedgeOf(lonely);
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
    assert.match(h, new RegExp(`as calls: ${n} export\\b`), `${line} → ${h}`);
  }
  // a plain object / argument is still a value
  const r = await impactOf({ "lib.js": LIB, "use.js": ["register({ target });", "const t = { go: target };"] }, "target");
  assert.match(hedgeOf(r), /2 passed as a value/);
});
