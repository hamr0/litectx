// impact() sweeps every file the index holds: hidden dirs and tracked-but-gitignored (`git add -f`) files
// included, untracked ignored files (node_modules) left out.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { LiteCtx } from "../src/index.js";

test("callers in hidden dirs and force-added ignored files count; ignored untracked files do not", async () => {
  const root = mkdtempSync(join(tmpdir(), "litectx-hidden-"));
  const w = (n, ...lines) => {
    mkdirSync(dirname(join(root, n)), { recursive: true });
    writeFileSync(join(root, n), lines.join("\n") + "\n");
  };
  const call = 'const { target } = require("../lib.js");\ntarget();';
  w("lib.js", "function target() {", "  return 1;", "}", "module.exports = { target };");
  w(".gitignore", "vendor/", "node_modules/");
  w(".scripts/release.js", call);
  w("vendor/gen.js", call);
  w("node_modules/dep/index.js", "target(); target();");
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { stdio: "ignore" });
  git("init", "-q");
  git("add", ".");
  git("add", "-f", "vendor/gen.js");
  const ctx = new LiteCtx({ root, dbPath: ":memory:" });
  try {
    await ctx.index();
    w(".scripts/new.js", call); // untracked, written after the last index
    const r = await ctx.impact("target");
    assert.deepEqual(r.callers.map((c) => c.path).sort(), [".scripts/new.js", ".scripts/release.js", "vendor/gen.js"]);
    assert.equal(r.mentions, 7, "export line + 2 per caller, nothing from node_modules");
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
});
