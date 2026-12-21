// impact(symbol, { file }) — pick ONE of several same-name definitions. Callers stay name-based (never
// dropped: under-count is the dangerous direction), so the other defs are hedged instead.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteCtx } from "../src/index.js";

async function withCtx(fn) {
  const root = mkdtempSync(join(tmpdir(), "litectx-pick-"));
  const w = (n, l) => writeFileSync(join(root, n), l.join("\n") + "\n");
  w("a.js", ["export function dup() {", "  return 1;", "}"]);
  w("b.js", ["export function dup() {", "  return 2;", "}"]);
  w("c.js", ['import { dup } from "./a.js";', "export function go() {", "  return dup();", "}"]);
  const ctx = new LiteCtx({ root, dbPath: ":memory:" });
  await ctx.index();
  try {
    await fn(ctx, root);
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const hedge = (r, re) => r.hedges.find((h) => re.test(h));

test("no file given + several defs: all defs, one hedge naming them", async () => {
  await withCtx(async (ctx) => {
    const r = await ctx.impact("dup");
    assert.deepEqual(r.defs.map((d) => d.path), ["a.js", "b.js"]);
    assert.match(hedge(r, /definitions named dup/), /a\.js, b\.js/);
  });
});

test("file given: only that def, callers still name-based, other defs hedged", async () => {
  await withCtx(async (ctx, root) => {
    const all = await ctx.impact("dup");
    for (const file of ["a.js", "./a.js", join(root, "a.js")]) {
      const r = await ctx.impact("dup", { file });
      assert.deepEqual(r.defs.map((d) => d.path), ["a.js"]);
      assert.equal(r.refCount, all.refCount, "never drops callers");
      assert.deepEqual(r.callers, all.callers);
      assert.match(hedge(r, /other definition\(s\) named dup/), /1 other definition\(s\) named dup \(b\.js\) — some callers may be theirs/);
    }
  });
});

test("file with no such def -> null; single def gets no multi-def hedge", async () => {
  await withCtx(async (ctx) => {
    assert.equal(await ctx.impact("dup", { file: "c.js" }), null);
    assert.equal(await ctx.impact("dup", { file: "nope.js" }), null);
    const r = await ctx.impact("go");
    assert.equal(hedge(r, /definitions? named/), undefined);
  });
});
