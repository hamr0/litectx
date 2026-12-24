// A symbol name is text, never a pattern: string-named methods carry regex metacharacters, and impact()
// puts the name into regular expressions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteCtx } from "../src/index.js";

for (const name of ['"a)b"', '"("', '"[x"', '"a*+?"', '"a\\\\"', '"(a+)+$"']) {
  test(`impact on a method named ${name}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "litectx-regex-"));
    writeFileSync(join(root, "a.js"), `export default class K { ${name}(){ return 1 } }\n`);
    // an importer, so the default-export pattern is built and run too
    writeFileSync(join(root, "b.js"), `import K from "./a.js";\nexport const k = new K();\nk[${name}]();\n`);
    const ctx = new LiteCtx({ root, dbPath: ":memory:" });
    try {
      await ctx.index();
      const r = await ctx.impact(name);
      assert.ok(r, "defined");
      assert.deepEqual(r.importedBy, ["b.js"]);
      assert.ok(r.mentions >= 1, `mentions ${r.mentions}`);
    } finally {
      ctx.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
