// Every tree-sitter tree the chunker parses must be FREED (`tree.delete()`): web-tree-sitter trees live
// on the WASM heap, which the JS GC never reclaims. Leaked trees grew the heap ~2 MB per call on a
// 175 KB file until the runtime hit `Aborted()` (~1,100 calls) — after which callSitesOf silently
// returned [] (an UNDER-count of impact's caller list, the §7.2-dangerous direction).
// Deterministic check: spy on `Parser#parse`, wrap each returned tree's `delete`, assert all freed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Parser from "web-tree-sitter";
import { chunkFile, analyzeBody, callSitesOf, reExportsOf, importBindingsOf, signatureOf } from "../src/chunker.js";

// `Parser#parse` is non-configurable, but the Tree prototype is patchable: record every tree whose
// `rootNode` is read (all chunker code reads it) and which of them get `delete()`d.
async function withTreeSpy(fn) {
  await Parser.init();
  const p = new Parser();
  p.setLanguage(await Parser.Language.load(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "grammars", "tree-sitter-javascript.wasm")));
  const t = p.parse("a()");
  const proto = Object.getPrototypeOf(t);
  const rootDesc = Object.getOwnPropertyDescriptor(proto, "rootNode");
  const delDesc = Object.getOwnPropertyDescriptor(proto, "delete");
  t.delete();
  const seen = new Set();
  const freed = new Set();
  Object.defineProperty(proto, "rootNode", {
    ...rootDesc,
    get() {
      seen.add(this);
      return rootDesc.get.call(this);
    },
  });
  proto.delete = function () {
    freed.add(this);
    return delDesc.value.call(this);
  };
  try {
    await fn();
  } finally {
    Object.defineProperty(proto, "rootNode", rootDesc);
    Object.defineProperty(proto, "delete", delDesc);
  }
  return { parsed: seen.size, leaked: [...seen].filter((x) => !freed.has(x)).length };
}

const JS = 'import { a } from "./a.js";\nexport function f(x) {\n  return a(x);\n}\nclass K {\n  m() { return new K(); }\n}\n';

test("chunkFile / analyzeBody / callSitesOf / reExportsOf / importBindingsOf / signatureOf free every tree they parse", async () => {
  const { parsed, leaked } = await withTreeSpy(async () => {
    await chunkFile("a.js", JS);
    await analyzeBody("js", JS);
    await callSitesOf("js", JS, "a");
    await reExportsOf("js", 'export { a as b } from "./a.js";\n');
    await importBindingsOf("js", JS);
    await signatureOf("js", "export function f(x) {\n  return x;\n}\n");
    await signatureOf("js", "  m() {\n    return 1;\n  }\n"); // method chunk → wrapped re-parse (2 trees)
    await signatureOf("js", "const z = 1;\n"); // no def found → still frees
  });
  assert.ok(parsed >= 8, `expected the spy to see the parses, saw ${parsed}`);
  assert.equal(leaked, 0, "no parsed tree may be left on the WASM heap");
});
