// impact() reads callers from disk, so it must read definitions from disk too: line ranges stored in the
// index go stale with the first edit, and a shifted def range silently swallows real callers as "own def".

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteCtx } from "../src/index.js";

const A = ["export function foo() {", "  return 1;", "}", "export function bar() {", "  return 2;", "}"];

async function withRepo(fn) {
  const root = mkdtempSync(join(tmpdir(), "litectx-stale-"));
  const w = (p, lines) => writeFileSync(join(root, p), lines.join("\n") + "\n");
  w("a.js", A);
  w("b.js", ['import { foo } from "./a.js";', "foo();"]);
  const ctx = new LiteCtx({ root, include: [".js"], dbPath: ":memory:" });
  await ctx.index();
  try {
    await fn(ctx, w, root);
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const stale = (r) => r.hedges.filter((h) => h.startsWith("index is stale"));

test("lines shifted since indexing: callers on the old def range are kept; nothing is written", async () => {
  await withRepo(async (ctx, w) => {
    w("a.js", ["foo(); foo();", "foo(); foo();", "foo();", ...A, "export function brandNew() { return foo(); }"]);
    const before = [...ctx.store.loadIndex()];
    const r = await ctx.impact("foo");
    assert.equal(r.confirmed, 7);
    assert.deepEqual(r.defs, [{ path: "a.js", startLine: 3, endLine: 5 }]);
    assert.match(stale(r)[0], /stale for a\.js/);
    const added = await ctx.impact("brandNew");
    assert.deepEqual(added?.defs, [{ path: "a.js", startLine: 9, endLine: 9 }]);
    assert.equal(added.mentions, 0);
    assert.deepEqual([...ctx.store.loadIndex()], before, "the index is not touched");
    assert.equal(ctx.store.symbolDefs("brandNew").length, 0);
  });
});

test("a def in a file written since indexing is found; a removed or deleted def is gone", async () => {
  await withRepo(async (ctx, w, root) => {
    w("new.js", ["export function fresh() {}"]);
    w("b.js", ['import { fresh } from "./new.js";', "fresh(); fresh(); fresh();"]);
    const r = await ctx.impact("fresh");
    assert.equal(r?.confirmed, 3);
    assert.match(stale(r)[0], /new\.js/);
    w("a.js", A.slice(0, 3));
    assert.equal(await ctx.impact("bar"), null);
    rmSync(join(root, "a.js"));
    assert.equal(await ctx.impact("foo"), null);
  });
});

test("a fresh index carries no stale hedge", async () => {
  await withRepo(async (ctx) => assert.deepEqual(stale(await ctx.impact("foo")), []));
});

test("a def in a file written since indexing is found even when the name is already indexed elsewhere", async () => {
  await withRepo(async (ctx, w, root) => {
    w("new.js", ["export function foo() {", "  return 3;", "}"]);
    mkdirSync(join(root, "dist"));
    w("dist/bundle.js", ["export function foo() {}"]); // build output outside git: not a definition
    const r = await ctx.impact("foo");
    assert.deepEqual(r.defs.map((d) => d.path), ["a.js", "new.js"]);
    assert.match(stale(r)[0], /new\.js/);
    const picked = await ctx.impact("foo", { file: "new.js" });
    assert.deepEqual(picked?.defs, [{ path: "new.js", startLine: 0, endLine: 2 }]);
  });
});

test("an untracked definition gets the fix that works (git add), a tracked stale one still says run index", async () => {
  const root = mkdtempSync(join(tmpdir(), "litectx-untracked-"));
  const w = (p, lines) => writeFileSync(join(root, p), lines.join("\n") + "\n");
  const git = (...args) => execFileSync("git", ["-C", root, ...args]);
  git("init", "-q");
  w("a.js", A);
  git("add", "-A");
  const ctx = new LiteCtx({ root, include: [".js"], dbPath: ":memory:" });
  try {
    await ctx.index();
    w("[scratch].js", ["function foo() {}"]);
    w("a.js", ["// moved", ...A]);
    let r = await ctx.impact("foo");
    assert.deepEqual(stale(r), ["index is stale for a.js — definitions read from disk; run index"]);
    const untracked = (res) => res.hedges.filter((h) => h.startsWith("not tracked by git"));
    assert.deepEqual(untracked(r), ["not tracked by git: [scratch].js — definitions read from disk; only git-tracked files are indexed (new file: git add, then run index; ignored files, submodules and nested repos stay unindexed)"]);
    // following the hedges clears them
    git("add", "-A");
    r = await ctx.impact("foo");
    assert.match(stale(r)[0], /\[scratch\]\.js, a\.js/);
    assert.deepEqual(untracked(r), []);
    await ctx.index();
    r = await ctx.impact("foo");
    assert.deepEqual([...stale(r), ...untracked(r)], []);
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
});
