// A markdown section is stored with its heading as the chunk symbol (recall uses it). impact() must not
// read that as a definition of code.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteCtx } from "../src/index.js";

test("md headings are neither definitions nor callees", async () => {
  const dir = mkdtempSync(join(tmpdir(), "litectx-mddefs-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, "a.py"), "class Cache:\n    def get(self):\n        return external()\nCache()\n");
  writeFileSync(join(dir, "G.md"), "# Cache\ntext\n## Overview\nx\n## external\ny\n");
  const ctx = new LiteCtx({ root: dir });
  try {
    await ctx.index();
    const r = await ctx.impact("Cache");
    assert.deepEqual(r?.defs.map((d) => d.path), ["a.py"]);
    assert.equal(await ctx.impact("Overview"), null);
    assert.deepEqual((await ctx.impact("get"))?.callees, []);
  } finally {
    ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
