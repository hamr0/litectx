// The alias pass of impact() reads the import / export statements of every file that could pass a name
// on. A minified bundle made that cost minutes: every syntax node became a JS object, and a one-letter
// export name (`label as S`) matched almost every file as a substring. Deterministic checks (no clock):
// which files get parsed, how many nodes are expanded, and that no caller is lost by skipping.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Parser from "web-tree-sitter";
import { moduleLinksOf } from "../src/chunker.js";
import { LiteCtx } from "../src/index.js";

async function sampleTree() {
  await Parser.init();
  const p = new Parser();
  p.setLanguage(await Parser.Language.load(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "grammars", "tree-sitter-javascript.wasm")));
  return p.parse("a()");
}

/** run `fn` with `proto[key]`'s getter reporting each value it returns to `seen` */
async function spyGetter(proto, key, seen, fn) {
  const desc = Object.getOwnPropertyDescriptor(proto, key);
  Object.defineProperty(proto, key, {
    ...desc,
    get() {
      const v = desc.get.call(this);
      seen(v);
      return v;
    },
  });
  try {
    return await fn();
  } finally {
    Object.defineProperty(proto, key, desc);
  }
}

test("moduleLinksOf does not expand every node, and still finds a require inside a function body", async () => {
  const tree = await sampleTree();
  const nodeProto = Object.getPrototypeOf(tree.rootNode);
  tree.delete();
  const body = `${"function f(x) { if (x) { return [x, x + 1, { x }]; } }\n".repeat(200)}function g() { const { a: b } = require("./a.js"); b(); }\n`;
  let expanded = 0;
  const links = await spyGetter(nodeProto, "namedChildren", () => expanded++, () => moduleLinksOf("js", body));
  assert.deepEqual(links.imports, [{ imported: "a", local: "b", source: "./a.js" }]);
  assert.ok(expanded < 20, `only link statements should be expanded, expanded ${expanded} nodes`);
});

test("a one-letter export name: word matches only, same language only, no caller lost", async () => {
  const files = {
    "ui.js": "export function label() {}\nexport { label as S };\n",
    "use.js": 'import { S as y } from "./ui.js";\nexport function run() { y(); }\n',
    "noise.js": "// see ui\nexport const t = String(1);\n",
    "other.py": "# ui S\nS = 1\n",
    "lib.py": "def helper():\n    pass\n",
    "lazy.py": "def g():\n    from lib import helper as h\n    h()\n",
  };
  const dir = mkdtempSync(join(tmpdir(), "litectx-links-"));
  try {
    for (const [p, body] of Object.entries(files)) writeFileSync(join(dir, p), body);
    const ctx = new LiteCtx({ root: dir, dbPath: ":memory:" });
    await ctx.index();
    const tree = await sampleTree();
    const treeProto = Object.getPrototypeOf(tree);
    tree.delete();
    const parsed = new Set();
    const r = await spyGetter(treeProto, "rootNode", (root) => parsed.add(root.text), () => ctx.impact("label"));
    assert.ok(r?.callers.some((c) => c.path === "use.js"), "the caller through `S` is found");
    assert.ok(parsed.has(files["use.js"]), "the spy sees the parses");
    assert.ok(!parsed.has(files["noise.js"]), "`String` is not the name `S`");
    assert.ok(!parsed.has(files["other.py"]), "Python cannot import from a .js file");
    const py = await ctx.impact("helper");
    assert.ok(py?.callers.some((c) => c.path === "lazy.py"), "an import inside a function body counts");
    ctx.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
