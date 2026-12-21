// integrations/claude/pre-edit-impact.mjs — the PreToolUse hook for Edit, MultiEdit and Write. Driven
// with real stdin payloads against a temp repo; it must never block, and stay silent when it has nothing to say.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { LiteCtx } from "../src/index.js";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "integrations", "claude", "pre-edit-impact.mjs");

const LIB = [
  "export function alpha() {",
  "  return 1;",
  "}",
  "export function beta() {",
  "  return 2;",
  "}",
  "export function gamma() {",
  "  return 3;",
  "}",
];

async function withRepo(fn) {
  const root = mkdtempSync(join(tmpdir(), "litectx-hook-"));
  mkdirSync(join(root, ".git"));
  const w = (n, l) => writeFileSync(join(root, n), l.join("\n") + "\n");
  w("lib.js", LIB);
  // alpha is called 3x, beta 1x, gamma never
  w("use.js", ['import { alpha, beta } from "./lib.js";', "export function run() {", "  alpha();", "  alpha();", "  alpha();", "  return beta();", "}"]);
  const ctx = new LiteCtx({ root });
  await ctx.index();
  ctx.close();
  try {
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function run(root, payload) {
  const r = spawnSync("node", [HOOK], { input: JSON.stringify({ cwd: root, ...payload }), encoding: "utf8" });
  assert.equal(r.status, 0, "never blocks");
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

test("Edit: reports the enclosing symbol", async () => {
  await withRepo(async (root) => {
    const out = run(root, { tool_name: "Edit", tool_input: { file_path: join(root, "lib.js"), old_string: "return 1;", new_string: "return 9;" } });
    assert.equal(out.permissionDecision, "allow");
    assert.match(out.additionalContext, /'alpha' risk:/);
    assert.match(out.additionalContext, /imported-by: use\.js/);
    assert.doesNotMatch(out.additionalContext, /'beta'/);
  });
});

test("MultiEdit: reports every edited symbol", async () => {
  await withRepo(async (root) => {
    const out = run(root, {
      tool_name: "MultiEdit",
      tool_input: {
        file_path: join(root, "lib.js"),
        edits: [
          { old_string: "return 1;", new_string: "return 9;" },
          { old_string: "return 2;", new_string: "return 8;" },
          { old_string: "not in the file", new_string: "x" },
        ],
      },
    });
    assert.match(out.additionalContext, /'alpha' risk:/);
    assert.match(out.additionalContext, /'beta' risk:/);
  });
});

test("Write over an existing file: reports changed/removed symbols with callers, highest first, not untouched ones", async () => {
  await withRepo(async (root) => {
    // beta removed, alpha body changed, gamma identical (and has no callers anyway)
    const next = ["export function alpha() {", "  return 100;", "}", "export function gamma() {", "  return 3;", "}"].join("\n");
    const out = run(root, { tool_name: "Write", tool_input: { file_path: join(root, "lib.js"), content: next } });
    const msg = out.additionalContext;
    assert.match(msg, /'alpha' risk:/);
    assert.match(msg, /'beta' risk:/);
    assert.doesNotMatch(msg, /'gamma'/);
    assert.ok(msg.indexOf("'alpha'") < msg.indexOf("'beta'"), "highest blast radius first");
  });
});

test("Write that changes nothing relevant, or creates a new file, stays silent", async () => {
  await withRepo(async (root) => {
    assert.equal(run(root, { tool_name: "Write", tool_input: { file_path: join(root, "lib.js"), content: LIB.join("\n") + "\n" } }), null);
    assert.equal(run(root, { tool_name: "Write", tool_input: { file_path: join(root, "fresh.js"), content: "export function alpha() {}\n" } }), null);
    assert.equal(run(root, { tool_name: "Write", tool_input: { file_path: join(root, "notes.md"), content: "x" } }), null);
  });
});
