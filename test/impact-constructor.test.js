// `__init__` / `constructor` are never written at the call site (`Foo()` / `new Foo()`), so impact on the
// name alone read low "review candidate" for a class that is plainly constructed: a false isolation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteCtx } from "../src/index.js";

async function hedgesOf(files, symbol) {
  const root = mkdtempSync(join(tmpdir(), "litectx-ctor-"));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body);
  const ctx = new LiteCtx({ root, dbPath: ":memory:" });
  try {
    await ctx.index();
    const r = await ctx.impact(symbol);
    assert.ok(r, `${symbol} is defined`);
    return r.hedges.join("\n");
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const FILES = {
  "a.py": "class Conn:\n    def __init__(self):\n        pass\n\n\nclass Pool:\n    def __init__(self):\n        pass\n\n\nConn()\nPool()\n",
  "b.js": "export class Client {\n  constructor(url) {\n    this.url = url;\n  }\n}\nnew Client('x');\n",
};

test("impact on a constructor names its classes and never says review candidate", async () => {
  for (const [symbol, names] of [["__init__", "Conn, Pool"], ["constructor", "Client"]]) {
    const hedges = await hedgesOf(FILES, symbol);
    assert.match(hedges, new RegExp(`run impact on the class name \\(${names}\\)`));
    assert.doesNotMatch(hedges, /review candidate|external consumers/);
  }
});

test("a plain function named __init__ is still an ordinary symbol", async () => {
  const hedges = await hedgesOf({ "c.py": "def __init__():\n    pass\n" }, "__init__");
  assert.match(hedges, /review candidate/);
  assert.doesNotMatch(hedges, /class name/);
});
