// A file that fails to PARSE during the caller-confirm pass must be reported by impact(), not swallowed:
// its mentions stay counted (refCount/risk unchanged) but its calls are unconfirmed — say so in a hedge.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Parser from "web-tree-sitter";
import { LiteCtx } from "../src/index.js";

// The fault is a real one, a grammar that will not load: the caller is a .tsx file written AFTER index(),
// so nothing has loaded that grammar yet (a loaded parser is cached for the process: run the failing case first).
async function run(failParse) {
  const root = mkdtempSync(join(tmpdir(), "litectx-parsefail-"));
  writeFileSync(join(root, "lib.js"), "export function target() {\n  return 1;\n}\n");
  const ctx = new LiteCtx({ root, dbPath: ":memory:" });
  await ctx.index();
  writeFileSync(join(root, "use.tsx"), 'import { target } from "./lib.js";\nexport const go = () => target();\n');
  const load = Parser.Language.load;
  try {
    if (failParse) Parser.Language.load = async () => { throw new Error("forced grammar failure"); };
    return await ctx.impact("target");
  } finally {
    Parser.Language.load = load;
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const hedgeOf = (r) => r.hedges.find((h) => /couldn't be parsed/.test(h));

test("a file that fails to parse is named in a hedge; refCount / risk / mentions are unchanged", async () => {
  const bad = await run(true);
  const ok = await run(false);
  assert.equal(hedgeOf(ok), undefined);
  assert.equal(ok.confirmed, 1);
  assert.match(hedgeOf(bad), /^1 file\(s\) couldn't be parsed \(use\.tsx\) — their mentions are counted but calls not confirmed$/);
  assert.equal(bad.confirmed, 0, "calls in the unparsed file are unconfirmed");
  assert.equal(bad.mentions, ok.mentions, "mentions still counted");
  assert.equal(bad.refCount, ok.refCount);
  assert.equal(bad.risk, ok.risk);
});
