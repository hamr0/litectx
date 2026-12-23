// Names a definition does not carry itself: a function bound to a const / class field / CommonJS export,
// TS enum and abstract class, and module-level constants. All used to read "not defined", which also kept
// the pre-edit hook silent.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { LiteCtx } from "../src/index.js";
import { chunkFile } from "../src/chunker.js";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "integrations", "claude", "pre-edit-impact.mjs");

const FILES = {
  "lib.js": `export const arrowConst = async (a) => a;
export const fnExpr = function () {
  return 1;
};
export let letArrow = async () => 2;
export class Box {
  handle = () => {
    return 3;
  };
}
exports.cjsNamed = function () {};
module.exports.cjsArrow = () => 4;
export const save = () => {
  return api.save();
};
export const RETRIES = 3;
const path = require("node:path");
console.log = () => {};
obj.patched = () => {};
`,
  "types.ts": `export enum Color { Red, Green }
export abstract class Repo { abstract find(): void; }
export const CONFIG: Record<string, number> = { a: 1 };
export const Card = (): number => 1;
export class Panel { onOpen = () => 1; }
`,
  "consts.py": `SCHEMA_VERSION = 7
`,
  "use.js": `import { arrowConst, fnExpr, letArrow, Box, save, RETRIES } from "./lib.js";
export function run() {
  arrowConst(RETRIES);
  fnExpr();
  letArrow();
  new Box().handle();
  exports.cjsNamed();
  module.exports.cjsArrow();
  save();
}
export const wrap = () => fnExpr();
`,
  "gen.js": `export function* plainGen() { yield 1; }
export async function* asyncGen() { yield 2; }
export const boundGen = function* () {};
`,
  "gen.ts": `export async function* tsGen(): AsyncGenerator<number> { yield 1; }
`,
  "use-gen.js": `import { plainGen, asyncGen, boundGen } from "./gen.js";
import { tsGen } from "./gen.ts";
export function drain() {
  plainGen();
  asyncGen();
  boundGen();
  tsGen();
}
`,
  "use.ts": `import { Color, Repo, CONFIG, Card, Panel } from "./types";
export class Impl extends Repo { find() {} }
export function pick() { return [Color.Red, CONFIG.a, Card(), new Panel().onOpen()]; }
`,
  "use.py": `from consts import SCHEMA_VERSION
print(SCHEMA_VERSION)
`,
};

/** @type {string} */
let root;
/** @type {LiteCtx} */
let ctx;
before(async () => {
  root = mkdtempSync(join(tmpdir(), "litectx-bound-"));
  mkdirSync(join(root, ".git"));
  for (const [n, body] of Object.entries(FILES)) writeFileSync(join(root, n), body);
  ctx = new LiteCtx({ root });
  await ctx.index();
});
after(() => {
  ctx.close();
  rmSync(root, { recursive: true, force: true });
});

const assess = async (symbol) => {
  const r = await ctx.impact(symbol);
  assert.ok(r, `${symbol} is defined`);
  return r;
};

for (const [symbol, file, line] of [
  ["arrowConst", "lib.js", 0],
  ["fnExpr", "lib.js", 1],
  ["letArrow", "lib.js", 4],
  ["handle", "lib.js", 6],
  ["cjsNamed", "lib.js", 10],
  ["cjsArrow", "lib.js", 11],
  ["Card", "types.ts", 3],
  ["onOpen", "types.ts", 4],
  ["plainGen", "gen.js", 0],
  ["asyncGen", "gen.js", 1],
  ["boundGen", "gen.js", 2],
  ["tsGen", "gen.ts", 0],
]) {
  test(`function value: ${symbol} is a def with its caller`, async () => {
    const r = await assess(symbol);
    assert.deepEqual(r.defs.map((d) => [d.path, d.startLine]), [[file, line]]);
    assert.ok(r.confirmed >= 1, JSON.stringify(r.callers));
  });
}

for (const [symbol, file] of [["Color", "types.ts"], ["Repo", "types.ts"], ["CONFIG", "types.ts"], ["RETRIES", "lib.js"], ["SCHEMA_VERSION", "consts.py"]]) {
  test(`declaration: ${symbol} is a def with its users`, async () => {
    const r = await assess(symbol);
    assert.deepEqual(r.defs.map((d) => d.path), [file]);
    assert.ok(r.refCount >= 1);
    assert.ok(r.importedBy.length >= 1);
  });
}

test("no def from a require binding, a patched property, or an unknown name", async () => {
  for (const s of ["path", "log", "patched", "nope", "a b"]) assert.equal(await ctx.impact(s), null, s);
});

test("a member call inside a same-named bound wrapper is still counted", async () => {
  const r = await assess("save");
  assert.ok(r.callers.some((c) => c.path === "lib.js" && c.line === 13), JSON.stringify(r.callers));
});

test("a bound name is the caller symbol and a callee", async () => {
  const r = await assess("arrowConst");
  assert.equal(r.callers[0].symbol, "run");
  assert.ok((await assess("fnExpr")).callers.some((c) => c.symbol === "wrap"));
  assert.ok((await assess("run")).callees.includes("arrowConst"));
});

test("names that add no recall weight are marked quiet", async () => {
  const chunks = [...(await chunkFile("types.ts", FILES["types.ts"])), ...(await chunkFile("lib.js", FILES["lib.js"]))];
  const quiet = chunks.filter((c) => c.quiet).map((c) => c.symbol);
  for (const s of ["Color", "Repo", "Card", "arrowConst", "handle", "cjsArrow"]) assert.ok(quiet.includes(s), s);
  assert.ok(!chunks.find((c) => c.symbol === "Box")?.quiet);
});

test("pre-edit hook: an edit inside an arrow const reports it", () => {
  const r = spawnSync("node", [HOOK], {
    input: JSON.stringify({ cwd: root, tool_name: "Edit", tool_input: { file_path: join(root, "lib.js"), old_string: "return api.save();", new_string: "return 0;" } }),
    encoding: "utf8",
  });
  assert.equal(r.status, 0);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /'save' risk:/);
});

test("recall still points at the declared function, not a local arrow inside it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "litectx-bound-recall-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, "a.js"), `export function outer() {\n  const zebraHelper = () => "quokka";\n  return zebraHelper();\n}\n`);
  const c = new LiteCtx({ root: dir });
  try {
    await c.index();
    const [hit] = await c.recall("quokka", { kind: "code" });
    assert.equal(hit.chunk?.symbol, "outer");
  } finally {
    c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recall's symbol-name boost lists declared names only", () => {
  const boosted = (path) => ctx.store.db.prepare("SELECT body FROM docs WHERE path = ?").get(path).body.split("\n")[1];
  assert.equal(boosted("lib.js"), "Box");
  assert.equal(boosted("types.ts"), "Panel");
});

test("opts.file finds the constant in that file when another file defines the name as a function", async () => {
  const dir = mkdtempSync(join(tmpdir(), "litectx-bound-file-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, "a.js"), "export const Button = wrap((p) => p);\n");
  writeFileSync(join(dir, "b.js"), "function Button() {}\nButton();\n");
  const c = new LiteCtx({ root: dir });
  try {
    await c.index();
    const r = await c.impact("Button", { file: "a.js" });
    assert.deepEqual(r?.defs.map((d) => d.path), ["a.js"]);
  } finally {
    c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a call inside a nameless callback is attributed to the named function around it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "litectx-bound-cb-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, "a.js"), "export function target() {}\n");
  writeFileSync(join(dir, "b.js"), `import { target } from "./a.js";
export class Runner { runAll(items) { return items.map((x) => target(x)); } }
export function process(list) { list.forEach(function (y) { target(y); }); }
[1].forEach(() => target());
`);
  const c = new LiteCtx({ root: dir });
  try {
    await c.index();
    const r = await c.impact("target");
    assert.deepEqual(r?.callers.map((x) => x.symbol), ["runAll", "process", null]);
  } finally {
    c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
