// CLI output stays readable for a widely imported name, and a UTF-8 BOM does not move line 1's columns.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiteCtx } from "../src/index.js";

const BIN = fileURLToPath(new URL("../bin/litectx.js", import.meta.url));

test("imported-by is capped like called-by; an import on a BOM line is read as an import", async () => {
  const dir = mkdtempSync(join(tmpdir(), "litectx-clinoise-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, "a.js"), "export function target() {}\n");
  writeFileSync(join(dir, "bom.js"), '\uFEFFimport { target } from "./a.js";\n');
  for (let i = 0; i < 18; i++) writeFileSync(join(dir, `i${i}.js`), 'import { target } from "./a.js";\n');
  const ctx = new LiteCtx({ root: dir });
  try {
    await ctx.index();
    const r = await ctx.impact("target");
    assert.deepEqual(r?.hedges.filter((h) => /mention/.test(h)), ["19 import/export mention(s), not calls — counted in the risk (§7.2)"]);
    const { stdout } = spawnSync(process.execPath, [BIN, "impact", "target", "--root", dir], { encoding: "utf8" });
    assert.equal(stdout.split("\n").filter((l) => l.startsWith("  imported-by")).length, 15);
    assert.match(stdout, /4 more importers/);
  } finally {
    ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
