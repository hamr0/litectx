// .mts / .cts are TypeScript and .pyi is Python: indexed, searchable, and their calls counted.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteCtx } from "../src/index.js";

test(".mts / .cts callers are counted and .pyi is indexed and searchable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "litectx-ext-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, "a.js"), "export function target() {}\n");
  writeFileSync(join(dir, "m.mts"), 'import { target } from "./a.js";\nexport const run = (): void => target();\n');
  writeFileSync(join(dir, "c.cts"), 'const { target } = require("./a.js");\ntarget();\n');
  writeFileSync(join(dir, "s.pyi"), "def stubbed() -> None: ...\n");
  const ctx = new LiteCtx({ root: dir });
  try {
    await ctx.index();
    const r = await ctx.impact("target");
    assert.deepEqual(r?.callers.map((c) => c.path), ["c.cts", "m.mts"]);
    assert.deepEqual((await ctx.impact("stubbed"))?.defs.map((d) => d.path), ["s.pyi"]);
    assert.deepEqual((await ctx.recall("stubbed", { kind: "code" })).map((h) => h.path), ["s.pyi"]);
  } finally {
    ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
