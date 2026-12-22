#!/usr/bin/env node
// Optional Claude Code PreToolUse hook (Edit, MultiEdit, Write) — surfaces litectx `impact()` (blast radius + a
// low/med/high risk bucket) for the symbol you're about to edit, as `additionalContext` the model
// sees before the edit. Edit/MultiEdit: the symbol enclosing each edit. Write over an EXISTING file: the
// symbols whose definition the new content changes or removes (a few, highest blast radius first). This is the LSP-free replacement for an aurora-LSP pre-edit check: same
// idea (warn before touching a high-fan-in symbol), but the reference count comes from litectx's
// ripgrep + tree-sitter resolution, no language server.
//
// Opt-in and self-contained: nothing in the library depends on this file (see ../README in
// integrations/claude). It reads the tool payload on stdin, NEVER blocks the edit (always allow),
// and stays silent unless it finds a defined symbol with a real blast radius. Imports the library
// in-process (one node spawn per edit, no subprocess fan-out).
//
// Wiring (settings.json), pointed at your checkout:
//   "PreToolUse": [{ "matcher": "Edit|MultiEdit|Write", "hooks": [{ "type": "command",
//     "command": "node /ABS/PATH/litectx/integrations/claude/pre-edit-impact.mjs" }] }]

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { LiteCtx } from "../../src/index.js";

const CODE_EXT = /\.(py|js|ts|jsx|tsx|mjs|cjs)$/; // litectx v1 languages (python + js/ts family)
// Definition patterns, scanned upward from the edit site to find the enclosing symbol whose blast
// radius matters. Best-effort by design — impact() returns null for anything not a defined symbol,
// so a wrong guess simply no-ops (matches litectx's "over-count safe, a risk bucket not a proof").
const DEF_RE = [
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, // python def
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_]\w*)/, // js/ts function
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_]\w*)/, // class
  // binding ONLY when the RHS is a function/arrow — never a plain local like `const a = b.c`
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
];
// class/object methods carry no keyword: `name(args) {`. Lowest priority, and guarded against
// control-flow words (`if (x) {`) and the keywords that the patterns above already own.
const METHOD_RE = /^\s*(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|async\s+|get\s+|set\s+|\*\s*)*([A-Za-z_]\w*)\s*\([^)]*\)\s*\{/;
const NOT_A_SYMBOL = new Set(["if", "for", "while", "switch", "catch", "return", "function", "class", "else", "do", "try", "with", "const", "let", "var", "new", "await", "case", "typeof"]);

const indentOf = (s) => (s.match(/^[ \t]*/) ?? [""])[0].length;
const opensBlock = (s) => /\{\s*$/.test(s) || /:\s*$/.test(s); // js block open, or python `def ...:`
const matchDef = (line) => {
  for (const re of DEF_RE) {
    const m = re.exec(line);
    if (m) return m[1];
  }
  const mm = METHOD_RE.exec(line);
  return mm && !NOT_A_SYMBOL.has(mm[1]) ? mm[1] : null;
};

// The symbol whose BODY encloses the edit. Scanning upward, a candidate only counts as the
// encloser if it sits at shallower indentation than the edit AND opens a block — so a one-line
// local (`const f = x => x`) can't shadow the real function, and a method isn't lost to its class.
// The edit line itself is always eligible (editing a signature names that symbol).
const symbolAt = (lines, line0) => {
  const top = Math.min(line0, lines.length - 1);
  const editIndent = indentOf(lines[top] ?? "");
  for (let i = top; i >= 0; i--) {
    if (i !== top && (indentOf(lines[i]) >= editIndent || !opensBlock(lines[i]))) continue;
    const sym = matchDef(lines[i]);
    if (sym) return sym;
  }
  return null;
};

const bail = () => process.exit(0); // every failure path = allow the edit, add nothing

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

// name → the text of its definition region (def line up to the next def line), for a whole file.
// Keyed by name: a same-named method in two classes collapses to the last — fine for "changed?".
const regionsOf = (text) => {
  const lines = text.split("\n");
  const starts = [];
  lines.forEach((l, i) => {
    const sym = matchDef(l);
    if (sym) starts.push([i, sym]);
  });
  const out = new Map();
  starts.forEach(([i, sym], k) => out.set(sym, lines.slice(i, k + 1 < starts.length ? starts[k + 1][0] : lines.length).join("\n")));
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
const lines = content.split("\n");
if (tool === "Write") {
  const next = regionsOf(String(ti.content ?? ""));
  for (const [sym, region] of regionsOf(content)) if (next.get(sym) !== region) symbols.add(sym); // changed or removed
} else {
  const olds = tool === "MultiEdit" ? (ti.edits ?? []).map((e) => e?.old_string ?? "") : [ti.old_string ?? ""];
  for (const oldStr of olds) {
    const at = oldStr ? content.indexOf(oldStr) : 0;
    if (oldStr && at < 0) continue; // can't locate the edit → don't guess
    const sym = symbolAt(lines, oldStr ? content.slice(0, at).split("\n").length - 1 : 0);
    if (sym) symbols.add(sym);
  }
}
if (!symbols.size) bail();

const ctx = new LiteCtx({ root: repoRoot(cwd) });
const found = [];
try {
  if (ctx.size() > 0) {
    for (const sym of [...symbols].slice(0, tool === "Write" ? MAX_CANDIDATES : MAX_SYMBOLS * 3)) {
      const r = await ctx.impact(sym, { file: relative(ctx.root, file) });
      if (r && (tool !== "Write" || r.refCount > 0 || r.mentions > 0)) found.push(r);
    }
  }
} catch {
  // ripgrep missing, parse error, etc. — surface nothing rather than break the edit
}
ctx.close();
if (!found.length) bail();
found.sort((a, b) => b.refCount - a.refCount);

const describe = (r) => {
  let msg = `litectx impact — '${r.symbol}' risk:${r.risk.toUpperCase()} · ${r.refCount} refs (confirmed ${r.confirmed} / code ${r.codeMentions} / mentions ${r.mentions}) · complexity ${r.complexity}`;
  if (r.importedBy.length) msg += `\nimported-by: ${r.importedBy.slice(0, 8).join(", ")}${r.importedBy.length > 8 ? `, +${r.importedBy.length - 8} more` : ""}`;
  if (r.callers.length) {
    const shown = r.callers
      .slice(0, 8)
      .map((c) => `${c.path}:${c.line + 1}${c.symbol ? ` (${c.symbol})` : ""}`)
      .join(", ");
    msg += `\ncalled-by: ${shown}${r.callers.length > 8 ? `, +${r.callers.length - 8} more` : ""}`;
  }
  if (r.risk === "high") msg += `\n⚠️ HIGH IMPACT — review the callers above before editing.`;
  for (const h of r.hedges) msg += `\n⚠ ${h}`;
  return msg;
};

process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      additionalContext: found.slice(0, MAX_SYMBOLS).map(describe).join("\n\n"),
    },
  })
);
process.exit(0);
