// impact().importedBy — the files that import the symbol, whether or not they call it. Over-count safe:
// an import that is never called still shows up, and the def file never lists itself.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteCtx } from "../src/index.js";

async function impactOf(files, symbol) {
  const root = mkdtempSync(join(tmpdir(), "litectx-impby-"));
  for (const [name, lines] of Object.entries(files)) writeFileSync(join(root, name), lines.join("\n") + "\n");
  const ctx = new LiteCtx({ root, dbPath: ":memory:" });
  await ctx.index();
  try {
    return await ctx.impact(symbol);
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("importedBy lists files that import the symbol, called or not (sorted, def file excluded)", async () => {
  const r = await impactOf(
    {
      "lib.js": ["export function target() {", "  return 1;", "}", "export const self = () => target();"],
      "c.js": ['import { target } from "./lib.js";', "export const go = () => target();"],
      "b.js": ['import { target } from "./lib.js";', "export const unused = 1;"], // imports, never calls
      "d.js": ["export const other = 2;"], // unrelated
    },
    "target"
  );
  assert.ok(r);
  assert.deepEqual(r.importedBy, ["b.js", "c.js"]);
  assert.ok(r.callers.some((c) => c.path === "c.js") && !r.callers.some((c) => c.path === "b.js"), "b imports but never calls");
});

test("importedBy catches a CJS require destructure", async () => {
  const r = await impactOf(
    {
      "lib.js": ["function target() {", "  return 1;", "}", "module.exports = { target };"],
      "u.js": ['const { target } = require("./lib.js");', "exports.n = 1;"],
    },
    "target"
  );
  assert.deepEqual(r.importedBy, ["u.js"]);
});

test("importedBy is [] when nothing imports it", async () => {
  const r = await impactOf({ "lib.js": ["export function target() {", "  return 1;", "}"] }, "target");
  assert.deepEqual(r.importedBy, []);
});

test("importedBy adds the graph's importers: namespace, CJS module, default, and module-object use", async () => {
  const r = await impactOf(
    {
      "lib.js": ["export default function target() {", "  return 1;", "}", "export const other = 2;"],
      "ns.js": ['import * as lib from "./lib.js";', "export const a = lib;"], // never writes the name
      "cjs.js": ['const lib = require("./lib.js");', "module.exports = lib;"],
      "def.js": ['import whatever from "./lib.js";', "export const b = () => whatever();"],
      "use.js": ['import { other } from "./lib.js";', "export const c = other;"], // takes a different name only
    },
    "target"
  );
  assert.deepEqual(r.importedBy, ["cjs.js", "def.js", "ns.js"]);
});

test("importedBy: a default import is not an importer of a named export", async () => {
  const r = await impactOf(
    {
      "lib.js": ["export function target() {", "  return 1;", "}", "export default 5;"],
      "d.js": ['import five from "./lib.js";', "export const a = five;"],
      "m.js": ['import def from "./lib.js";', "export const b = () => def.target();"], // mentions it
    },
    "target"
  );
  assert.deepEqual(r.importedBy, ["m.js"]);
});
