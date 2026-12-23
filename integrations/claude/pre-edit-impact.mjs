#!/usr/bin/env node
// Optional Claude Code PreToolUse hook (Edit, MultiEdit, Write) — surfaces litectx `impact()` (blast radius + a
// low/med/high risk bucket) for the symbol being edited, as `additionalContext`. Claude reads it
// together with the edit's result, so after the edit has run, not before it. Edit/MultiEdit: the symbol
// enclosing each edit. Write over an EXISTING file: the symbols whose definition the new content changes or
// removes (a few, highest blast radius first). This is the LSP-free replacement for an aurora-LSP pre-edit
// check: same idea (warn about touching a high-fan-in symbol), but the reference count comes from litectx's
// ripgrep + tree-sitter resolution, no language server.
//
// Opt-in and self-contained: nothing in the library depends on this file (see ../README in
// integrations/claude). It reads the tool payload on stdin and only ADDS a warning: it never
// blocks the edit and returns no permission decision, so your permission prompts stay as they are.
// It reports the defined symbols it finds, 0-ref ones included (a Write: only those with a ref or a
// mention), says so when the check failed, and stays silent when it has nothing to report (e.g. not a
// code file, a new file, an unindexed repo, no defined symbol). Imports the library
// in-process (one node spawn per edit, no subprocess fan-out).
//
// Wiring (settings.json), pointed at your checkout:
//   "PreToolUse": [{ "matcher": "Edit|MultiEdit|Write", "hooks": [{ "type": "command",
//     "command": "node /ABS/PATH/litectx/integrations/claude/pre-edit-impact.mjs" }] }]

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { chunkFile } from "../../src/chunker.js";
import { LiteCtx } from "../../src/index.js";

const CODE_EXT = /\.(py|pyi|js|ts|jsx|tsx|mjs|cjs|mts|cts)$/; // litectx v1 languages (python + js/ts family)
// The enclosing symbol comes from the indexer's own chunker, run on the file as it is NOW: line ranges
// stored in the index go stale with the first edit of a session, and nothing re-indexes between edits.
const CTOR = new Set(["__init__", "constructor"]); // callers name the class, never these
const contains = (outer, c) => outer.startLine <= c.startLine && outer.endLine >= c.endLine;
const size = (c) => c.endLine - c.startLine;
const innermost = (chunks) => chunks.sort((x, y) => size(x) - size(y))[0];
// a function bound to a name (`const pick = () => …`) is often a local helper: an edit in it is also an edit
// of what encloses it, which may carry the larger blast radius
const BOUND = new Set(["arrow_function", "function_expression", "generator_function"]);

/** the file's named chunks, a constructor renamed to its class */
const symbolsOf = async (path, text) => {
  const named = (await chunkFile(path, text)).filter((c) => c.symbol);
  return named.map((c) => {
    if (!CTOR.has(c.symbol)) return c;
    const cls = innermost(named.filter((o) => /class/.test(o.nodeType) && contains(o, c)));
    return { ...c, symbol: cls?.symbol ?? c.symbol };
  });
};

/** the innermost symbol on the line, plus — while that one is a bound function — the next one out */
const symbolsAt = (chunks, line0) => {
  const around = chunks.filter((c) => c.startLine <= line0 && c.endLine >= line0).sort((x, y) => size(x) - size(y));
  let end = 1;
  while (end < around.length && BOUND.has(around[end - 1].nodeType)) end++;
  return around.slice(0, end).map((c) => c.symbol);
};

const bail = () => process.exit(0); // exit with no output: the edit goes on as if there were no hook

/** nearest .git ancestor of `start`, or `start` itself */
function repoRoot(start) {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) return start;
    dir = up;
  }
}

const MAX_SYMBOLS = 3; // how many symbols one tool call reports
const MAX_CANDIDATES = 8; // how many impact() sweeps a Write may trigger (each is an rg run)

// name → the text a symbol owns (its chunk minus the named chunks nested in it, blank lines aside), so a
// method edit does not also read as a change to its class. Same-named symbols are pooled: fine for "changed?".
const regionsOf = async (path, text) => {
  const lines = text.split("\n");
  const chunks = await symbolsOf(path, text);
  const out = new Map();
  for (const c of chunks) {
    // a bound helper's lines stay in its owner's region too, so changing one reports both
    const inner = chunks.filter((o) => o !== c && !BOUND.has(o.nodeType) && contains(c, o) && size(o) < size(c));
    const own = lines.slice(c.startLine, c.endLine + 1).filter((l, i) => l.trim() && !inner.some((o) => o.startLine <= c.startLine + i && o.endLine >= c.startLine + i));
    out.set(c.symbol, (out.get(c.symbol) ?? "") + own.join("\n") + "\n");
  }
  return out;
};

let data;
try {
  data = JSON.parse(readFileSync(0, "utf8"));
} catch {
  bail();
}
const tool = data.tool_name ?? "Edit";
const ti = data.tool_input ?? {};
const file = ti.file_path ?? "";
const cwd = data.cwd || process.cwd();
if (!file || !CODE_EXT.test(file)) bail();

let content;
try {
  content = readFileSync(file, "utf8");
} catch {
  bail(); // also a Write that creates a new file: nothing existing to break
}

// the symbols to assess
const symbols = new Set();
if (tool === "Write") {
  const next = await regionsOf(file, String(ti.content ?? ""));
  for (const [sym, region] of await regionsOf(file, content)) if (next.get(sym) !== region) symbols.add(sym); // changed or removed
} else {
  const chunks = await symbolsOf(file, content);
  const olds = tool === "MultiEdit" ? (ti.edits ?? []).map((e) => e?.old_string ?? "") : [ti.old_string ?? ""];
  for (const oldStr of olds) {
    const at = oldStr ? content.indexOf(oldStr) : 0;
    if (oldStr && at < 0) continue; // can't locate the edit → don't guess
    for (const sym of symbolsAt(chunks, oldStr ? content.slice(0, at).split("\n").length - 1 : 0)) symbols.add(sym);
  }
}
if (!symbols.size) bail();

let ctx;
const found = [];
let unchecked = []; // symbols not assessed (past the sweep cap, or the check failed): said, never silently dropped
let failure = "";
try {
  ctx = new LiteCtx({ root: repoRoot(cwd) }); // opens the index: throws on a corrupt or unreadable one
  if (ctx.size() > 0) {
    const cap = tool === "Write" ? MAX_CANDIDATES : MAX_SYMBOLS * 3;
    unchecked = [...symbols];
    for (const sym of [...symbols].slice(0, cap)) {
      const r = await ctx.impact(sym, { file: relative(ctx.root, file) });
      unchecked.shift();
      if (r && (tool !== "Write" || r.refCount > 0 || r.mentions > 0)) found.push(r);
    }
  }
} catch (e) {
  // ripgrep missing, unreadable index, etc. — say so rather than read as clean; the edit is not blocked
  failure = e?.code === "RIPGREP_MISSING" ? "ripgrep (rg) is not on PATH" : String(e?.message ?? e).split("\n")[0].slice(0, 120);
  if (!unchecked.length) unchecked = [...symbols];
}
try {
  ctx?.close();
} catch {
  // a broken index must not cost the report built above
}
if (!found.length && !unchecked.length) bail();
found.sort((a, b) => b.refCount - a.refCount);

const list = (names) => names.slice(0, 8).join(", ") + (names.length > 8 ? `, +${names.length - 8} more` : "");
const describe = (r) => {
  let msg = `litectx impact — '${r.symbol}' risk:${r.risk.toUpperCase()} · ${r.refCount} refs (confirmed ${r.confirmed} / code ${r.codeMentions} / mentions ${r.mentions}) · complexity ${r.complexity}`;
  if (r.importedBy.length) msg += `\nimported-by: ${list(r.importedBy)}`;
  if (r.callers.length) msg += `\ncalled-by: ${list(r.callers.map((c) => `${c.path}:${c.line + 1}${c.symbol ? ` (${c.symbol})` : ""}`))}`;
  if (r.risk === "high") msg += `\n⚠️ HIGH IMPACT — this edit may affect the callers above; review them.`;
  for (const h of r.hedges) msg += `\n⚠ ${h}`;
  return msg;
};

const sections = found.slice(0, MAX_SYMBOLS).map(describe);
// checked, with something to show, but ranked past what is shown
const rest = found.slice(MAX_SYMBOLS).filter((r) => r.refCount > 0 || r.mentions > 0);
if (rest.length) {
  sections.push(`⚠ litectx impact — ${rest.length} more checked, not shown: ${list(rest.map((r) => `${r.symbol} (${r.risk.toUpperCase()}, ${r.refCount} refs)`))}. Run impact on them.`);
}
if (unchecked.length) {
  const what = failure ? `the check failed (${failure}). ${unchecked.length} symbol(s)` : `${unchecked.length} more symbol(s)`;
  sections.push(`⚠ litectx impact — ${what} not checked: ${list(unchecked)}. Run impact on them before relying on this.`);
}

process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: sections.join("\n\n"),
    },
  })
);
process.exit(0);
