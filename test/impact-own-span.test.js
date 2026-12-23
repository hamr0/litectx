// "Own definition" is the def's exact span, not its lines: a use on the line that defines the symbol is a
// use. Excluding it by line read 0 refs / low for a symbol that is called — the dangerous under-count.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteCtx } from "../src/index.js";

/** @param {string} file @param {string} body @param {string} symbol */
async function impactOf(file, body, symbol) {
  const root = mkdtempSync(join(tmpdir(), "litectx-span-"));
  writeFileSync(join(root, file), body);
  const ctx = new LiteCtx({ root, dbPath: ":memory:" });
  try {
    await ctx.index();
    const r = await ctx.impact(symbol);
    assert.ok(r, `${symbol} should be defined`);
    return r;
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const used = [
  ["a.js", "const size = (p) => p.length; export const total = size([1]);\n", "arrow, used after"],
  ["a.js", "export const total = size([1]); function size(p) { return p.length; }\n", "function, used before"],
  ["a.js", "export const total = size([1]); const size = (p) => p.length;\n", "arrow, used before"],
  ["a.ts", "export const size = (p: number[]): number => p.length; export const total: number = size([1]);\n", "ts"],
  ["a.py", "size = lambda p: len(p); total = size([1])\n", "python lambda"],
  ["a.py", "total = size([1]); size = lambda p: len(p)\n", "python lambda, used before"],
  ["a.js", "const size = 4; export const area = size * size;\n", "module constant"],
  ["a.js", "function size() {} size();\n", "call after the closing brace"],
  ["a.js", "\ufeffconst size = (p) => p.length; export const total = size([1]);\n", "BOM"],
  ["a.js", "function size(p) {\n  return p;\n} export const total = size(1);\n", "after a multi-line body"],
];
for (const [file, body, label] of used) {
  test(`impact counts a use on the definition's own line: ${label}`, async () => {
    const r = await impactOf(file, body, "size");
    assert.ok(r.refCount >= 1, `refs ${r.refCount}`);
    assert.ok(!r.hedges.some((h) => /review candidate/.test(h)), r.hedges.join("; "));
  });
}

const unused = [
  ["a.js", "const size = (p) => p.length;\n"],
  ["a.js", "export function size(p) { return p; }\n"],
  ["a.js", "module.exports = { size: function size(p) { return p; } };\n"],
  ["a.js", "export class A { size = () => 1; }\n"],
  ["a.py", "size = lambda p: len(p)\n"],
  ["a.py", "def size(p): return p\n"],
  ["a.js", "/** size of p */\nconst size = (p) => p.length;\n"],
  ["a.js", "function size(n) {\n  return n ? size(n - 1) : 0;\n}\n"],
  ["a.js", "\ufefffunction size(n) { return n ? size(n - 1) : 0; }\n"],
];
for (const [file, body] of unused) {
  test(`impact does not count a definition as its own use: ${JSON.stringify(body)}`, async () => {
    const r = await impactOf(file, body, "size");
    assert.equal(r.mentions, 0);
    assert.equal(r.refCount, 0);
  });
}

test("impact still counts delegation inside a same-named def on one line", async () => {
  const r = await impactOf("a.js", "export class A { close() { this._db.close(); } }\n", "close");
  assert.equal(r.refCount, 1);
});
