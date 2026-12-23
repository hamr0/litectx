// `super.hook()` / `super().hook()` inside a same-named def calls the parent's method: it used to be dropped
// as "inside its own def", so an overridden method with a live delegation read as unused.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteCtx } from "../src/index.js";

test("super delegation inside a same-named def is a caller; plain recursion is not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "litectx-super-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(
    join(dir, "a.js"),
    `export class Base { hook() { return 1; } }
export class Child extends Base { hook() { return super.hook() + 1; } }
export function walk(n) { return n && walk(n.next); }
`,
  );
  writeFileSync(
    join(dir, "b.py"),
    `class Base:
    def ping(self):
        return 1

class Child(Base):
    def ping(self):
        return super().ping() + 1

class Old(Base):
    def ping(self):
        return super(Old, self).ping()

    def walk2(self, n):
        return self.walk2(n)
`,
  );
  const ctx = new LiteCtx({ root: dir });
  try {
    await ctx.index();
    for (const [symbol, lines] of /** @type {[string, number[]][]} */ ([["hook", [1]], ["ping", [6, 10]], ["walk", []], ["walk2", []]])) {
      const r = await ctx.impact(symbol);
      assert.deepEqual(r?.callers.map((c) => c.line), lines, symbol);
      assert.equal(r?.codeMentions, lines.length, symbol);
    }
  } finally {
    ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a member call on another receiver inside a same-named def is a caller; this/self recursion is not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "litectx-delegate-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(
    join(dir, "a.js"),
    `export class A {
  run() { return this.inner.run(); }
  stop() { return this.stop() + this?.stop() + stop(); }
  list() { return [...this.list()]; }
  load() { return this.self.load(); }
  save() { return [...db.save()]; }
}
export function use(a) { a.stop(); a.list(); }
`,
  );
  writeFileSync(
    join(dir, "b.py"),
    `class B:
    def close(self):
        self._db.close()

    def fetch(self, client):
        return client.fetch()

    def spin(self):
        return self.spin() or spin()

def use(b):
    b.spin()
`,
  );
  const ctx = new LiteCtx({ root: dir });
  try {
    await ctx.index();
    for (const [symbol, lines] of /** @type {[string, number[]][]} */ ([
      ["run", [1]], ["load", [4]], ["save", [5]], ["close", [2]], ["fetch", [5]], ["stop", [7]], ["list", [7]], ["spin", [11]],
    ])) {
      const r = await ctx.impact(symbol);
      assert.deepEqual(r?.callers.map((c) => c.line), lines, symbol);
      assert.equal(r?.codeMentions, lines.length, symbol);
    }
  } finally {
    ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
