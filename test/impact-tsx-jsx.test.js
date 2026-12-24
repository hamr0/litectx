// `.tsx` / `.jsx` files are indexed and searched, and a JSX render (`<Card />`) is a confirmed call of
// `Card`. Before this, a util used only from components read as 0 callers / low risk with no hedge.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LiteCtx } from "../src/index.js";
import { analyzeBody, chunkFile, signatureOf } from "../src/chunker.js";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "integrations", "claude", "pre-edit-impact.mjs");

const FILES = {
  "utils.ts": ["export function formatDate(d: Date): string {", "  return d.toISOString();", "}"],
  "Card.tsx": [
    "export function Card({ title }: { title: string }) {",
    "  return <div className=\"card\">{title}</div>;",
    "}",
  ],
  "App.tsx": [
    'import { formatDate } from "./utils";',
    'import { Card } from "./Card";',
    "export function App(): JSX.Element {",
    "  const when: string = formatDate(new Date());",
    "  return (",
    "    <>",
    "      <Card title={when} />",
    "      <Card title={when}>",
    "        <span>x</span>",
    "      </Card>",
    "    </>",
    "  );",
    "}",
  ],
  "legacy.jsx": ['import { formatDate } from "./utils";', "export function Legacy() {", "  return <p>{formatDate(new Date())}</p>;", "}"],
};

async function withRepo(files, fn) {
  const root = mkdtempSync(join(tmpdir(), "litectx-tsx-"));
  mkdirSync(join(root, ".git"));
  for (const [name, lines] of Object.entries(files)) writeFileSync(join(root, name), lines.join("\n") + "\n");
  const ctx = new LiteCtx({ root });
  try {
    await ctx.index();
    await fn(ctx, root);
  } finally {
    ctx.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("a util called only from .tsx/.jsx has those callers and importers", async () => {
  await withRepo(FILES, async (ctx) => {
    const r = await ctx.impact("formatDate");
    assert.deepEqual(r.callers.map((c) => `${c.path}:${c.symbol}`).sort(), ["App.tsx:App", "legacy.jsx:Legacy"]);
    assert.deepEqual(r.importedBy, ["App.tsx", "legacy.jsx"]);
  });
});

test("rendering a component is a confirmed call; the closing tag is not a second reference", async () => {
  await withRepo(FILES, async (ctx) => {
    const r = await ctx.impact("Card");
    assert.equal(r.confirmed, 2);
    assert.deepEqual(r.callers.map((c) => `${c.path}:${c.line}`), ["App.tsx:6", "App.tsx:7"]);
    assert.equal(r.codeMentions, 3, "the import + 2 renders; not </Card>, not the \"./Card\" path");
    assert.deepEqual(r.importedBy, ["App.tsx"]);
    assert.deepEqual(r.hedges.filter((h) => /confirmed as calls|import\/export/.test(h)).map((h) => h.split(",")[0]), ["1 import/export mention(s)"]);
    assert.deepEqual((await ctx.impact("App")).callees, ["Card", "formatDate"]);
  });
});

test("member-expression and .jsx renders confirm; lowercase JSX tags are HTML, not calls", async () => {
  await withRepo(
    {
      "lib.js": ["export function Item() {", "  return null;", "}", "export function button() {", "  return 1;", "}"],
      "a.jsx": ['import * as ui from "./lib";', "export function A() {", "  return <ui.Item>x</ui.Item>;", "}"],
      "b.tsx": ["export function B() {", "  return <button>go</button>;", "}"],
    },
    async (ctx) => {
      assert.deepEqual((await ctx.impact("Item")).callers.map((c) => c.path), ["a.jsx"]);
      assert.equal((await ctx.impact("button")).confirmed, 0);
    }
  );
});

test(".tsx chunks, signature and body analysis parse with the TSX grammar; recall links imports", async () => {
  const body = FILES["App.tsx"].join("\n");
  const chunks = await chunkFile("App.tsx", body);
  assert.ok(chunks.some((c) => c.symbol === "App" && c.nodeType === "function_declaration"));
  const app = chunks.find((c) => c.symbol === "App").text;
  assert.equal((await signatureOf("tsx", app)).signature, "export function App(): JSX.Element");
  assert.deepEqual((await analyzeBody("tsx", app)).calls.filter((c) => c === "Card"), ["Card", "Card"]);
  await withRepo(FILES, async (ctx) => {
    const hits = await ctx.recall("formatDate", { kind: "code", n: 10 });
    assert.equal(hits.find((h) => h.path === "App.tsx").format, "tsx");
    assert.equal(ctx.store.edgeCount(), 3, "App → utils, App → Card, legacy.jsx → utils");
  });
});

test("pre-edit hook reports for an edit to a .tsx file", async () => {
  await withRepo(FILES, async (ctx, root) => {
    ctx.close();
    const input = { cwd: root, tool_name: "Edit", tool_input: { file_path: join(root, "Card.tsx"), old_string: "{title}</div>", new_string: "{title}!</div>" } };
    const r = spawnSync("node", [HOOK], { input: JSON.stringify(input), encoding: "utf8" });
    assert.equal(r.status, 0);
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /'Card' risk:[\s\S]*imported-by: App\.tsx/);
  });
});
