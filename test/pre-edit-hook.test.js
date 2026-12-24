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

function run(root, payload, env = process.env) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: root, ...payload }), encoding: "utf8", env });
  assert.equal(r.status, 0, "never blocks");
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

test("Edit: reports the enclosing symbol", async () => {
  await withRepo(async (root) => {
    const out = run(root, { tool_name: "Edit", tool_input: { file_path: join(root, "lib.js"), old_string: "return 1;", new_string: "return 9;" } });
    assert.equal(out.permissionDecision, undefined, "the hook must not skip the permission prompt");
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

async function withFiles(files, fn) {
  const root = mkdtempSync(join(tmpdir(), "litectx-hook-"));
  mkdirSync(join(root, ".git"));
  for (const [n, l] of Object.entries(files)) writeFileSync(join(root, n), l.join("\n") + "\n");
  const ctx = new LiteCtx({ root });
  await ctx.index();
  ctx.close();
  try {
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const reported = (root, file, old_string) =>
  [...(run(root, { tool_name: "Edit", tool_input: { file_path: join(root, file), old_string, new_string: "x" } })?.additionalContext.matchAll(/impact — '(\w+)'/g) ?? [])].map((m) => m[1]);

test("Edit: constructors report the class; multi-line signatures and typed TS methods report themselves", async () => {
  await withFiles(
    {
      "m.py": ["def early():", "    return 0", "", "class Conn:", "    def __init__(self, a):", "        self.a = a", "", "def spread(", "    a,", "    b,", ") -> int:", "    return a + b"],
      "k.ts": ["export class Box {", "  constructor() {", "    this.n = 1;", "  }", "  open(a: string): Promise<void> {", "    return go(a);", "  }", "}"],
      "u.py": ["from m import Conn, spread", "def use():", "    Conn(1)", "    spread(1, 2)"],
      "u.ts": ['import { Box } from "./k";', "export const go2 = () => new Box().open('x');"],
    },
    async (root) => {
      assert.deepEqual(reported(root, "m.py", "self.a = a"), ["Conn"]);
      assert.deepEqual(reported(root, "m.py", "return a + b"), ["spread"]);
      assert.deepEqual(reported(root, "k.ts", "this.n = 1;"), ["Box"]);
      assert.deepEqual(reported(root, "k.ts", "return go(a);"), ["open"]);
    }
  );
});

test("Edit: picks by the file's current lines, not the stale index", async () => {
  await withFiles({ "lib.js": LIB, "use.js": ['import { alpha } from "./lib.js";', "alpha();"] }, async (root) => {
    writeFileSync(join(root, "lib.js"), ["// added", "", "", "", "", "", ...LIB].join("\n") + "\n"); // not re-indexed
    assert.deepEqual(reported(root, "lib.js", "return 1;"), ["alpha"]);
  });
});

test("Write: editing one method does not also report its untouched class", async () => {
  const lib = ["export class Box {", "  open() {", "    return 1;", "  }", "  shut() {", "    return 2;", "  }", "}"];
  await withFiles({ "lib.js": lib, "use.js": ['import { Box } from "./lib.js";', "new Box().open();", "new Box().shut();"] }, async (root) => {
    const content = lib.join("\n").replace("return 1;", "return 9;") + "\n";
    const msg = run(root, { tool_name: "Write", tool_input: { file_path: join(root, "lib.js"), content } }).additionalContext;
    assert.match(msg, /'open' risk:/);
    assert.doesNotMatch(msg, /'Box'|'shut'/);
  });
});

test("Edit / Write in a local arrow helper also reports the enclosing function, highest risk first", async () => {
  const lib = ["export function outer(x) {", "  const helper = (n) => {", "    return n + 1;", "  };", "  return helper(x);", "}"];
  const use = ['import { outer } from "./lib.js";', "outer(1);", "outer(2);", "outer(3);", "outer(4);"];
  await withFiles({ "lib.js": lib, "use.js": use }, async (root) => {
    assert.deepEqual(reported(root, "lib.js", "return n + 1;"), ["outer", "helper"]);
    const content = lib.join("\n").replace("return n + 1;", "return n + 2;") + "\n";
    const msg = run(root, { tool_name: "Write", tool_input: { file_path: join(root, "lib.js"), content } }).additionalContext;
    assert.match(msg, /'outer' risk:MEDIUM[^]*'helper'/);
  });
});

test("a HIGH symbol's warning does not ask for a review before the edit (Claude reads it after the edit ran)", async () => {
  const use = ['import { alpha } from "./lib.js";', ...Array(12).fill("alpha();")];
  await withFiles({ "lib.js": LIB, "use.js": use }, async (root) => {
    const out = run(root, { tool_name: "Edit", tool_input: { file_path: join(root, "lib.js"), old_string: "return 1;", new_string: "return 9;" } });
    assert.match(out.additionalContext, /'alpha' risk:HIGH/);
    assert.match(out.additionalContext, /HIGH IMPACT — this edit may affect the callers above; review them\./);
    assert.doesNotMatch(out.additionalContext, /before editing/);
  });
});

test("symbols past the sweep cap are named as not checked, never silently dropped (Write and MultiEdit)", async () => {
  const names = Array.from({ length: 10 }, (_, i) => `fn${i}`);
  const lib = names.flatMap((n, i) => [`export function ${n}() {`, `  return ${i};`, "}"]);
  // only the last one has callers: it is past both caps
  await withFiles({ "lib.js": lib, "use.js": ['import { fn9 } from "./lib.js";', "fn9();", "fn9();"] }, async (root) => {
    const file_path = join(root, "lib.js");
    const content = lib.join("\n").replace(/return (\d);/g, "return $1 + 1;") + "\n";
    const write = run(root, { tool_name: "Write", tool_input: { file_path, content } });
    assert.match(write.additionalContext, /2 more symbol\(s\) not checked: fn8, fn9\./);
    const edits = names.map((_, i) => ({ old_string: `return ${i};`, new_string: "return 0;" }));
    const multi = run(root, { tool_name: "MultiEdit", tool_input: { file_path, edits } });
    assert.match(multi.additionalContext, /1 more symbol\(s\) not checked: fn9\./);
  });
});

test("checked symbols ranked past the three shown are named, not dropped", async () => {
  const names = Array.from({ length: 5 }, (_, i) => `fn${i}`);
  const lib = names.flatMap((n, i) => [`export function ${n}() {`, `  return ${i};`, "}"]);
  const use = [`import { ${names} } from "./lib.js";`, ...names.flatMap((n, i) => Array(5 - i).fill(`${n}();`))];
  await withFiles({ "lib.js": lib, "use.js": use }, async (root) => {
    const content = lib.join("\n").replace(/return (\d);/g, "return $1 + 1;") + "\n";
    const msg = run(root, { tool_name: "Write", tool_input: { file_path: join(root, "lib.js"), content } }).additionalContext;
    assert.match(msg, /2 more checked, not shown: fn3 \([A-Z]+, \d+ refs\), fn4 \([A-Z]+, \d+ refs\)\./);
    assert.doesNotMatch(msg, /not checked/);
  });
});

test("when impact() fails (no ripgrep) the hook says so and names every symbol, with no permission decision", async () => {
  const names = Array.from({ length: 10 }, (_, i) => `fn${i}`);
  const lib = names.flatMap((n, i) => [`export function ${n}() {`, `  return ${i};`, "}"]);
  await withFiles({ "lib.js": lib }, async (root) => {
    const content = lib.join("\n").replace(/return (\d);/g, "return $1 + 1;") + "\n";
    const env = { ...process.env, PATH: join(root, "no-bin") };
    const out = run(root, { tool_name: "Write", tool_input: { file_path: join(root, "lib.js"), content } }, env);
    assert.equal(out.permissionDecision, undefined, "a failed check must not skip the permission prompt");
    assert.match(out.additionalContext, /the check failed \(ripgrep \(rg\) is not on PATH\)\. 10 symbol\(s\) not checked: fn0, .*, \+2 more\./);
  });
});

test("a corrupt index.db is reported as a failed check, not a crash", async () => {
  await withRepo(async (root) => {
    for (const f of ["index.db-wal", "index.db-shm"]) rmSync(join(root, ".litectx", f), { force: true });
    writeFileSync(join(root, ".litectx", "index.db"), "not a database\n".repeat(500));
    const payload = { cwd: root, tool_name: "Edit", tool_input: { file_path: join(root, "lib.js"), old_string: "return 1;", new_string: "return 9;" } };
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: "utf8" });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, "");
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    assert.equal(out.permissionDecision, undefined);
    assert.match(out.additionalContext, /the check failed \(.+\)\. 1 symbol\(s\) not checked: alpha\./);
  });
});

const named = (root, tool_name, tool_input) => {
  const msg = run(root, { tool_name, tool_input: { file_path: join(root, "lib.js"), ...tool_input } })?.additionalContext ?? "";
  return [...msg.matchAll(/impact — '(\w+)'/g)].map((m) => m[1]).sort();
};

test("Edit: an old_string starting above a function whose body changes reports it", async () => {
  const lib = ["export function alpha() {", "  return 1;", "}", "", "// about beta", "", "export function beta() {", "  return 2;", "}"];
  await withFiles({ "lib.js": lib }, async (root) => {
    const from_blank = { old_string: "\nexport function beta() {\n  return 2;", new_string: "\nexport function beta() {\n  return 9;" };
    assert.deepEqual(named(root, "Edit", from_blank), ["beta"]);
    const from_comment = { old_string: "// about beta\n\nexport function beta() {\n  return 2;", new_string: "// about beta\n\nexport function beta() {\n  return 9;" };
    assert.deepEqual(named(root, "Edit", from_comment), ["beta"]);
  });
});

test("Edit: every function an edit spans or replace_all touches is reported", async () => {
  await withRepo(async (root) => {
    const span = { old_string: "return 1;\n}\nexport function beta() {\n  return 2;", new_string: "return 7;\n}\nexport function beta() {\n  return 8;" };
    assert.deepEqual(named(root, "Edit", span), ["alpha", "beta"]);
    const removed = { old_string: "  return 1;\n}\nexport function beta() {\n  return 2;\n}\n", new_string: "  return 1;\n}\n" };
    assert.deepEqual(named(root, "Edit", removed), ["alpha", "beta"]);
    assert.deepEqual(named(root, "Edit", { old_string: "return", new_string: "yield", replace_all: true }), ["alpha", "beta", "gamma"]);
  });
});

test("MultiEdit: an old_string that only exists after an earlier edit is applied; a missing one is skipped", async () => {
  await withRepo(async (root) => {
    const edits = [
      { old_string: "return 1;", new_string: "return 100;" },
      { old_string: "not in the file", new_string: "x" },
      { old_string: "return 100;\n}\nexport function beta() {\n  return 2;", new_string: "return 100;\n}\nexport function beta() {\n  return 3;" },
    ];
    assert.deepEqual(named(root, "MultiEdit", { edits }), ["alpha", "beta"]);
  });
});

test("Edit: `$&` in new_string is literal text, not the match", async () => {
  await withRepo(async (root) => {
    // taken literally, beta is gone; expanded as a pattern, `$&` would put it back unchanged
    const old_string = "export function beta() {\n  return 2;\n}";
    assert.deepEqual(named(root, "Edit", { old_string: "return 1;\n}\n" + old_string, new_string: "return 1;\n}\n// $&\n" }), ["alpha", "beta"]);
  });
});

test("Edit: one function reports only itself, and top-level code between functions stays quiet", async () => {
  const lib = ["export function alpha() {", "  return 1;", "}", "", "console.log(1);", "", "export function beta() {", "  return 2;", "}"];
  await withFiles({ "lib.js": lib }, async (root) => {
    assert.deepEqual(named(root, "Edit", { old_string: "return 1;", new_string: "return 9;" }), ["alpha"]);
    assert.equal(run(root, { tool_name: "Edit", tool_input: { file_path: join(root, "lib.js"), old_string: "console.log(1);", new_string: "console.log(2);" } }), null);
  });
});

test("Edit: a result that no longer parses does not report the whole file", async () => {
  const lib = ["def alpha():", "    return 1", "", "def beta():", "    return 2", "", "def gamma():", "    return 3"];
  // the unclosed bracket swallows beta and gamma: the chunker no longer sees them
  await withFiles({ "lib.py": lib }, async (root) => {
    const tool_input = { file_path: join(root, "lib.py"), old_string: "return 1", new_string: "return (" };
    const msg = run(root, { tool_name: "Edit", tool_input }).additionalContext;
    assert.match(msg, /'alpha' risk:/);
    assert.doesNotMatch(msg, /beta|gamma/);
  });
});

test("Edit: a symbol on the old_string's first line is still named when four others outrank it", async () => {
  const names = Array.from({ length: 5 }, (_, i) => `fn${i}`);
  const lib = names.flatMap((n, i) => [`export function ${n}() {`, `  return ${i};`, "}"]);
  const use = [`import { ${names.slice(1)} } from "./lib.js";`, ...names.slice(1).flatMap((n) => [`${n}();`, `${n}();`])];
  await withFiles({ "lib.js": lib, "use.js": use }, async (root) => {
    const tool_input = { file_path: join(root, "lib.js"), old_string: lib.join("\n"), new_string: lib.join("\n").replace(/return (\d);/g, "return $1 + 1;") };
    assert.match(run(root, { tool_name: "Edit", tool_input }).additionalContext, /more checked, not shown: .*fn0 \(LOW, 0 refs\)/);
  });
});
