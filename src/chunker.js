// Symbol-level chunker (slice 2). tree-sitter (WASM) splits code into function/method/class
// chunks with line ranges; markdown splits into heading sections. These chunks are the
// structural SUBSTRATE (the `nodes` table) that block-level git-blame (slice 4) and call/
// import edges (slice 5) ride on — recall still gates on the file-level FTS index, so adding
// chunks holds the benchmark exactly (POC: poc/RESULTS.md "Slice-2 — dual-grain, not
// replacement"; pure chunk-BM25 regressed the file-target gate).
//
// Binding: web-tree-sitter pinned to 0.22.6 to match the vendored grammars' ABI. Native
// tree-sitter was ~3x SLOWER for this walk-heavy workload, identical output (POC: binding-bench).

import { fileURLToPath } from "node:url";
import { isJsTs, LANGDEFS, langForExt } from "./langdef.js";
import { classifyMention, isImportCall, isRequireValue } from "./mentions.js";
import { dirname, join, extname } from "node:path";
import Parser from "web-tree-sitter";

const GRAMMAR_DIR = join(dirname(fileURLToPath(import.meta.url)), "grammars");

/** @type {Promise<void> | null} */
let initPromise = null;
/** @type {Map<string, any>} grammar filename → ready Parser */
const parsers = new Map();

/**
 * @typedef {Object} Chunk
 * @property {string|null} symbol  symbol name when recoverable, else null
 * @property {string} nodeType     tree-sitter node type, or "preamble" | "section" | "file"
 * @property {number} startLine    0-based, inclusive
 * @property {number} endLine      0-based, inclusive
 * @property {string} text         chunk source text
 * @property {boolean} [quiet]     `symbol` is indexed for lookup but not term-boosted in recall
 */

/**
 * Lazily init the WASM runtime and load a grammar once, caching the ready parser.
 * @param {import("./langdef.js").LangDef} lang
 * @returns {Promise<any>}
 */
async function parserFor(lang) {
  if (!initPromise) initPromise = Parser.init();
  await initPromise;
  let p = parsers.get(lang.grammar);
  if (!p) {
    const language = await Parser.Language.load(join(GRAMMAR_DIR, lang.grammar));
    p = new Parser();
    p.setLanguage(language);
    parsers.set(lang.grammar, p);
  }
  return p;
}

// collect every def-node (recursive — nested methods/classes included; over-counting is
// acceptable per §7, the output is a risk bucket not a precise reference list).
function collectDefs(node, defTypes, out) {
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (!c) continue;
    if (defTypes.includes(c.type)) out.push(c);
    collectDefs(c, defTypes, out);
  }
  return out;
}

// A function VALUE has no name of its own: it takes the one it is bound to — `const f = () => {}`, a class
// field `handle = () => {}`, or a CommonJS export `exports.f = function () {}`. Other assignments
// (`obj.f = () => {}`, `console.log = …`) patch someone else's name and define nothing.
const FN_VALUE = new Set(["arrow_function", "function_expression", "generator_function"]);
// the binding parent → the field holding the value, and the fields that can hold the name (js / ts grammar)
const BINDERS = {
  variable_declarator: ["value", ["name"]],
  public_field_definition: ["value", ["name"]],
  field_definition: ["value", ["property"]],
  assignment_expression: ["right", ["left"]],
};
// declarations whose names are in the index but must not weigh on recall (see `quiet`)
const QUIET_TYPES = new Set(["enum_declaration", "abstract_class_declaration"]);

function boundName(node) {
  const p = node.parent;
  const binder = FN_VALUE.has(node.type) && p ? BINDERS[p.type] : null;
  if (!binder || p.childForFieldName(binder[0])?.id !== node.id) return null;
  let n = null;
  for (const f of binder[1]) n ??= p.childForFieldName(f);
  if (p.type === "assignment_expression") {
    if (n?.type !== "member_expression" || !["exports", "module.exports"].includes(n.childForFieldName("object")?.text)) return null;
    n = n.childForFieldName("property");
  }
  return n && /identifier$/.test(n.type) ? n.text : null; // not a destructuring pattern or `a["b"]`
}

function symbolName(node) {
  return node.childForFieldName("name")?.text ?? boundName(node);
}

function fileChunk(body) {
  const lines = body.split("\n");
  return { symbol: null, nodeType: "file", startLine: 0, endLine: Math.max(0, lines.length - 1), text: body };
}

async function chunkCode(lang, body) {
  const parser = await parserFor(lang);
  const tree = parser.parse(body);
  try {
    return chunkTree(lang, body, tree);
  } finally {
    tree.delete(); // free the WASM-heap tree: GC does not reach it (an unfreed tree per parse aborts the runtime)
  }
}

// the chunk + import extraction over an already-parsed tree; returns plain data only (no node refs),
// so the caller may free the tree as soon as this returns.
function chunkTree(lang, body, tree) {
  const lines = body.split("\n");
  const defs = collectDefs(tree.rootNode, lang.defTypes, []);

  /** @type {Chunk[]} */
  const chunks = defs.map((d) => {
    // a symbol's own documentation must ride IN its chunk, not orphan into `preamble` — JS/TS JSDoc
    // is a sibling node ABOVE the def, so extend the chunk upward over an adjacent doc-comment block.
    const start = docStartRow(lines, d.startPosition.row);
    const symbol = symbolName(d);
    // names recall's FTS body never carried (bound values, enum / abstract class): kept out of its
    // symbol-name term lift, so naming them for impact leaves ranking unchanged.
    const quiet = symbol !== null && (QUIET_TYPES.has(d.type) || !d.childForFieldName("name"));
    return {
      symbol,
      ...(quiet && { quiet }),
      nodeType: d.type,
      startLine: start,
      endLine: d.endPosition.row,
      text: lines.slice(start, d.endPosition.row + 1).join("\n"),
    };
  });

  // preamble: top-level lines no def-node owns (imports, module-level config/docstring) — so
  // file-level signals (module docstring, top-level constants) still land as a node. Uses the
  // EXTENDED chunk ranges so an attached doc-comment isn't double-counted here.
  const covered = new Array(lines.length).fill(false);
  for (const c of chunks) for (let i = c.startLine; i <= c.endLine; i++) covered[i] = true;
  const pre = lines.filter((_, i) => !covered[i]).join("\n").trim();
  if (pre) chunks.push({ symbol: null, nodeType: "preamble", startLine: 0, endLine: lines.length - 1, text: pre });
  return { chunks, imports: collectImports(tree.rootNode, lang) };
}

// Walk up from a def's first line over an IMMEDIATELY-adjacent comment block (JSDoc `/** … */`,
// contiguous `//`, or Python `#`) and return its first row, so the doc binds to the symbol it
// documents. A blank line breaks the association (the doc isn't this def's). Over-capture is
// acceptable (§7) — a mis-attached comment only widens a chunk, never drops a symbol.
function docStartRow(lines, defRow) {
  let start = defRow;
  for (let i = defRow - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (t === "") break; // not adjacent → leave for `preamble`
    const isComment =
      t.startsWith("//") || t.startsWith("#") || t.startsWith("/*") || t.startsWith("*") || t.endsWith("*/");
    if (!isComment) break; // reached code
    start = i;
    if (t.startsWith("/*")) break; // opening of a block comment — done
  }
  return start;
}

// strip surrounding quotes from a tree-sitter `string` node, preferring its string_fragment child.
function stringText(node) {
  for (let i = 0; i < node.namedChildCount; i++) {
    const c = node.namedChild(i);
    if (c.type === "string_fragment") return c.text;
  }
  return node.text.replace(/^['"`]|['"`]$/g, "");
}

// first ES-import `string` child (JS/TS) — present iff this is an ES `import … from "…"`.
function esImportSource(node) {
  for (let i = 0; i < node.namedChildCount; i++) {
    const c = node.namedChild(i);
    if (c.type === "string") return stringText(c);
  }
  return null;
}

// one Python import-node → its raw module specifier(s), reconstructed exactly as written
// (absolute "a.b.c", or relative ".x" / "..pkg.name"). `from m import a, b` also emits "m.a"/"m.b"
// so a submodule import resolves to its file. Over-collects safely (§7).
function pyImportSpecs(node, out) {
  if (node.type === "import_statement") {
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c.type === "dotted_name") out.push(c.text);
      else if (c.type === "aliased_import") {
        const d = c.namedChild(0); // the dotted_name being aliased
        if (d && d.type === "dotted_name") out.push(d.text);
      }
    }
    return;
  }
  // import_from_statement: first named child is the module (dotted_name | relative_import).
  const kids = [];
  for (let i = 0; i < node.namedChildCount; i++) kids.push(node.namedChild(i));
  if (!kids.length) return;
  const base = kids[0].text; // "aurora_core.activation" | "." | "..pkg"
  out.push(base);
  const rel = base.endsWith("."); // bare relative ("from . import x")
  for (const c of kids.slice(1)) {
    let name = null;
    if (c.type === "dotted_name") name = c.text;
    else if (c.type === "aliased_import") {
      const d = c.namedChild(0);
      name = d && d.type === "dotted_name" ? d.text : null;
    }
    if (name) out.push(rel ? base + name : base + "." + name);
  }
}

// collect raw import specifiers (resolved to files by edges.js). Driven by langdef.importTypes
// for declarative imports, plus require("…") call-expressions for CJS. Recurses fully so
// requires nested in functions are caught; over-collecting is safe (§7).
function collectImports(root, lang) {
  /** @type {string[]} */
  const out = [];
  const types = new Set(lang.importTypes ?? []);
  const py = lang.format === "py";
  (function walk(n) {
    if (types.has(n.type)) {
      if (py) pyImportSpecs(n, out);
      else {
        const s = esImportSource(n); // js/ts ES import
        if (s) out.push(s);
      }
    } else if (lang.requireCalls && n.type === "call_expression") {
      const fn = n.childForFieldName("function");
      if (fn && fn.text === "require") {
        const args = n.childForFieldName("arguments");
        const a = args && args.namedChildCount ? args.namedChild(0) : null;
        if (a && a.type === "string") out.push(stringText(a));
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i));
  })(root);
  return out;
}

// markdown → one chunk per heading section (heading line through the line before the next
// heading), plus a preamble for any text before the first heading.
function chunkMarkdown(body) {
  const lines = body.split("\n");
  const heads = [];
  for (let i = 0; i < lines.length; i++) if (/^#{1,6}\s/.test(lines[i])) heads.push(i);
  if (!heads.length) return [fileChunk(body)];

  /** @type {Chunk[]} */
  const chunks = [];
  if (heads[0] > 0) {
    const t = lines.slice(0, heads[0]).join("\n").trim();
    if (t) chunks.push({ symbol: null, nodeType: "preamble", startLine: 0, endLine: heads[0] - 1, text: t });
  }
  for (let h = 0; h < heads.length; h++) {
    const start = heads[h];
    const end = (h + 1 < heads.length ? heads[h + 1] : lines.length) - 1;
    chunks.push({
      symbol: lines[start].replace(/^#{1,6}\s+/, "").trim(),
      nodeType: "section",
      startLine: start,
      endLine: end,
      text: lines.slice(start, end + 1).join("\n"),
    });
  }
  return chunks;
}

/**
 * Split a file into symbol/section chunks AND collect its import specifiers, in a single parse,
 * routed by extension. Falls back to a single file-level chunk (no imports) for unsupported
 * types or on parse failure — both are additive substrate, recall never depends on them, so
 * this can never throw or block indexing.
 * @param {string} path  repo-relative path
 * @param {string} body  file contents
 * @returns {Promise<{ chunks: Chunk[], imports: string[] }>}
 */
export async function chunkAndImports(path, body) {
  const ext = extname(path).toLowerCase();
  if (ext === ".md") return { chunks: chunkMarkdown(body), imports: [] };
  const lang = langForExt(ext);
  if (!lang) return { chunks: [fileChunk(body)], imports: [] };
  try {
    const { chunks, imports } = await chunkCode(lang, body);
    return { chunks: chunks.length ? chunks : [fileChunk(body)], imports };
  } catch {
    return { chunks: [fileChunk(body)], imports: [] }; // parse error → file-level fallback
  }
}

/**
 * Symbol/section chunks for a file (imports discarded). Thin wrapper over {@link chunkAndImports}.
 * @param {string} path  repo-relative path
 * @param {string} body  file contents
 * @returns {Promise<Chunk[]>}
 */
export async function chunkFile(path, body) {
  return (await chunkAndImports(path, body)).chunks;
}

// ---- R-C7 compress() primitive: signature extraction (the render half assemble composes) ----

// first def-type node in a pre-order walk = the OUTERMOST symbol the chunk represents (a class
// before its methods, a function before a nested one). Mirrors collectDefs' ordering but stops early.
function firstDef(node, defTypes) {
  if (defTypes.has(node.type)) return node;
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (!c) continue;
    const found = firstDef(c, defTypes);
    if (found) return found;
  }
  return null;
}

// Locate the def a chunk body represents, returning the node and the byte offset of the body within
// whatever text was parsed. A METHOD chunk (`  foo() {…}`, `    def m(self):`) can't parse standalone
// — `method_definition` is only valid inside a class — so on a miss we re-parse inside a synthetic
// class wrapper and descend past it. `offset` maps the wrapped node's indices back onto `body`.
// Returns the parsed `trees` too: the def node is only valid until its tree is deleted, so the caller
// frees them (WASM-heap memory) once it has read what it needs.
function locateDef(parser, lang, format, body) {
  const defTypes = new Set(lang.defTypes);
  const tree = parser.parse(body);
  let def = firstDef(tree.rootNode, defTypes);
  if (def) return { def, offset: 0, trees: [tree] };
  // retry wrapped — Python is indentation-sensitive but a method chunk keeps its indent, so a bare
  // `class ɵW:` header makes it a valid suite; JS/TS take a brace block.
  const pre = format === "py" ? "class ɵW:\n" : "class ɵW {\n";
  const wrapped = format === "py" ? pre + body : pre + body + "\n}";
  const wtree = parser.parse(wrapped);
  const wrapper = firstDef(wtree.rootNode, defTypes); // the synthetic class
  const inner = wrapper && wrapper.childForFieldName("body");
  def = inner ? firstDef(inner, defTypes) : null;
  if (!def) {
    tree.delete();
    wtree.delete();
    return null;
  }
  return { def, offset: pre.length, trees: [tree, wtree] };
}

/**
 * The compact signature of a symbol's chunk body, for {@link import("./compress.js").compress}'s
 * `signature` tier: the declaration header (modifiers, name, params, return type) WITH its doc,
 * but WITHOUT the implementation body. Extraction is tree-sitter — cut at the def's `body` field —
 * because a naive line-slice mangled arrows / generics / multiline params (POC `rc7-compress-sig`:
 * tree-sitter 99% vs naive 32% on 303 real defs). The header is sliced from the chunk start (after
 * the leading doc-comment) to the body, so `export` / `async` / decorators are kept (they sit OUTSIDE
 * the inner def node). Doc placement is language-shaped: a JS/TS JSDoc rides ABOVE the header (the
 * chunker attaches it to the chunk); a Python docstring is the first in-body string, re-attached
 * BELOW the header. Returns null when nothing parses (markdown, preamble, parse failure) → the
 * caller falls back to verbatim.
 * @param {string} format  "py" | "js" | "ts" | "tsx"
 * @param {string} body    the symbol's source text (a chunk body)
 * @returns {Promise<{ name: string|null, signature: string } | null>}
 */
export async function signatureOf(format, body) {
  const lang = LANGDEFS[format];
  if (!lang) return null;
  let located;
  try {
    located = locateDef(await parserFor(lang), lang, format, body);
  } catch {
    return null;
  }
  if (!located) return null;
  try {
    return signatureFromDef(located, format, body);
  } finally {
    for (const t of located.trees) t.delete(); // WASM-heap trees are not GC'd; free once the strings are read
  }
}

// read the signature out of a located def; returns plain strings only (no node refs).
function signatureFromDef(located, format, body) {
  const { def, offset } = located;
  const name = def.childForFieldName("name")?.text ?? null;
  const bodyField = def.childForFieldName("body");
  // offsets are in the (possibly wrapped) parse text; subtract `offset` to map back onto `body`.
  const headerEnd = (bodyField ? bodyField.startIndex : def.endIndex) - offset;

  // JS/TS: the doc is a leading comment block at the chunk start (the chunker attaches it ABOVE the
  // def). Strip it from the header slice and re-prepend, so the header keeps `export`/`async` (which
  // live between the comment and the body). Python's doc is in-body, so leave its header untouched.
  const lead = isJsTs(format) ? body.match(/^\s*(\/\*[\s\S]*?\*\/|(?:[ \t]*\/\/.*\n)+)/) : null;
  const docEnd = lead ? lead[0].length : 0;
  const leadingDoc = lead ? lead[0].trim() : "";
  // strip the newline that connected the doc to the code (keep any code indentation) + trailing space.
  const header = body.slice(docEnd, headerEnd).replace(/^[ \t]*\n+/, "").replace(/\s+$/, "");

  // Python docstring: the first statement in the body suite, when it's a bare string expression.
  let pyDoc = "";
  if (format === "py" && bodyField) {
    const first = bodyField.namedChild(0);
    if (first && first.type === "expression_statement" && first.namedChild(0)?.type === "string") {
      pyDoc = first.namedChild(0).text;
    }
  }

  let signature = header;
  if (leadingDoc) signature = `${leadingDoc}\n${header}`;
  if (pyDoc) signature = `${header}\n    ${pyDoc}`;
  return { name, signature };
}

// ---- module-level constants: defs for impact() only, never chunks (recall and the index stay as they are) ----

/** @typedef {{ startRow: number, startCol: number, endRow: number, endCol: number }} Span  0-based, end exclusive */

/** @returns {Span} */
const spanOf = (/** @type {any} */ n) => ({ startRow: n.startPosition.row, startCol: n.startPosition.column, endRow: n.endPosition.row, endCol: n.endPosition.column });

/** the `name = <node>` / `{ name: <node> }` / `exports.name = <node>` around a def-node, when it is what names it */
function namingParent(node, name) {
  const p = node.parent;
  if (!p || (p.childForFieldName("value") ?? p.childForFieldName("right"))?.id !== node.id) return null;
  const key = p.childForFieldName("name") ?? p.childForFieldName("property") ?? p.childForFieldName("key") ?? p.childForFieldName("left");
  return (key?.childForFieldName("property") ?? key)?.text === name ? p : null;
}

/**
 * Where each def-node of `name` sits, to the column: the node, widened to the binding that names it
 * (`name = () => …`), plus each comment of its doc block. Line ranges are not enough:
 * `const f = () => 1; f();` uses `f` on the line that defines it. Parse failure → [].
 * @param {string} format
 * @param {string} body
 * @param {string} name
 * @returns {Promise<(Span & { bound: boolean })[]>}  `bound`: the def is a function value (its comments too)
 */
export async function defSpans(format, body, name) {
  const lang = LANGDEFS[format];
  if (!lang) return [];
  let tree;
  try {
    tree = (await parserFor(lang)).parse(body);
  } catch {
    return [];
  }
  try {
    const lines = body.split("\n");
    const comments = collectDefs(tree.rootNode, ["comment"], []);
    return collectDefs(tree.rootNode, lang.defTypes, [])
      .filter((d) => symbolName(d) === name)
      .flatMap((d) => {
        const row = d.startPosition.row;
        const docRow = docStartRow(lines, row);
        const docs = comments.filter((c) => c.startPosition.row >= docRow && c.endIndex <= d.startIndex);
        const bound = FN_VALUE.has(d.type);
        return [namingParent(d, name) ?? d, ...docs].map((n) => ({ ...spanOf(n), bound }));
      });
  } finally {
    tree.delete(); // WASM-heap tree: free it (not GC'd)
  }
}

/**
 * The module-level declarations of `name`: JS/TS `const|let|var name = …` (exported or not), Python
 * `name = …`. An import binding (`const x = require(…)`) declares nothing here. Parse failure → [].
 * @param {string} format  "py" | "js" | "ts" | "tsx"
 * @param {string} body    file contents
 * @param {string} name
 * @returns {Promise<{ startLine: number, endLine: number, text: string, span: Span }[]>}  lines are 0-based
 */
export async function moduleConstants(format, body, name) {
  const lang = LANGDEFS[format];
  if (!lang) return [];
  let tree;
  try {
    tree = (await parserFor(lang)).parse(body);
  } catch {
    return [];
  }
  try {
    /** @type {{ startLine: number, endLine: number, text: string, span: Span }[]} */
    const out = [];
    for (const top of tree.rootNode.namedChildren) {
      const st = top.type === "export_statement" ? top.childForFieldName("declaration") : top;
      if (!st) continue;
      const decls =
        st.type === "lexical_declaration" || st.type === "variable_declaration" ? st.namedChildren
        : st.type === "expression_statement" && st.namedChild(0)?.type === "assignment" ? [st.namedChild(0)]
        : [];
      for (const d of decls) {
        if (d.childForFieldName(format === "py" ? "left" : "name")?.text !== name) continue;
        if (isRequireValue(d.childForFieldName("value"))) continue;
        out.push({ startLine: st.startPosition.row, endLine: st.endPosition.row, text: top.text, span: spanOf(d) });
      }
    }
    return out;
  } finally {
    tree.delete();
  }
}

// ---- impact view (slice 5) primitives — all tree-sitter, no rg here (§7.1) ----

// The called NAME from a call node's `function` field: a bare identifier, or the rightmost
// member/attribute of `a.b.c()` → "c". Member/attribute calls resolve by method NAME only (no
// receiver typing — that is the LSP we deliberately don't have), which over-counts safely (§7.2).
function calleeName(fnNode) {
  if (!fnNode) return null;
  switch (fnNode.type) {
    case "identifier":
    case "property_identifier":
      return fnNode.text;
    case "attribute": { // python  obj.method
      const a = fnNode.childForFieldName("attribute");
      return a ? a.text : null;
    }
    case "member_expression": { // js/ts  obj.method
      const p = fnNode.childForFieldName("property");
      return p ? p.text : null;
    }
    default:
      return null;
  }
}

// the callee sub-node of a call-type node: `function` for a call, `constructor` for a JS/TS
// `new Foo()` (new_expression has no `function` field), `name` for a JSX element. A lowercase plain
// JSX name (`<div>`) is an HTML tag, never a binding → null.
function calleeNode(n) {
  if (n.type.startsWith("jsx_")) {
    const name = n.childForFieldName("name");
    return name?.type === "identifier" && /^[a-z]/.test(name.text) ? null : name;
  }
  return n.childForFieldName(n.type === "new_expression" ? "constructor" : "function");
}

// nearest NAMED enclosing def for a call site (its caller symbol), or null at module top level. A nameless
// def-node (a callback `x => f(x)`) is passed over: the caller is the function it sits in.
function enclosingDef(node, defTypes) {
  for (let p = node.parent; p; p = p.parent) {
    const name = defTypes.has(p.type) ? symbolName(p) : null;
    if (name) return name;
  }
  return null;
}

/**
 * Analyse one symbol's body: the names it CALLS (callees, by name) and its cyclomatic-ish
 * complexity (1 + decision-point count). Tree-sitter only; parse failure → empty/zero (never
 * throws — impact is a hedged view, not a hard dependency). Callees are raw names; the caller
 * resolves them against the indexed symbol set.
 * @param {string} format  "py" | "js" | "ts" | "tsx"
 * @param {string} body    the symbol's source text
 * @returns {Promise<{ calls: string[], complexity: number }>}
 */
export async function analyzeBody(format, body) {
  const lang = LANGDEFS[format];
  if (!lang) return { calls: [], complexity: 0 };
  let tree;
  try {
    tree = (await parserFor(lang)).parse(body);
  } catch {
    return { calls: [], complexity: 0 };
  }
  try {
    const callT = new Set(lang.callTypes);
    const branchT = new Set(lang.branchTypes);
    /** @type {string[]} */
    const calls = [];
    let complexity = 1; // the single base path through the symbol
    (function walk(n) {
      if (callT.has(n.type)) {
        const nm = calleeName(calleeNode(n));
        if (nm) calls.push(nm);
      }
      if (branchT.has(n.type)) complexity++;
      for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i));
    })(tree.rootNode);
    return { calls, complexity };
  } finally {
    tree.delete(); // WASM-heap tree: free it (not GC'd)
  }
}

// the confirm walk shared by callSitesOf / callSitesAndMentions: every call-type node (and bare
// decorator) that applies `name`, plus the ids of those nodes (to tell a mention that IS inside a
// confirmed site — e.g. a multi-line call — from one that is not). `ids` maps node id → the callee
// span [start, end), so only the callee text itself counts as "bound" (an argument that happens to
// repeat the name is a separate mention).
function confirmWalk(tree, lang, name) {
  const callT = new Set(lang.callTypes);
  const defT = new Set(lang.defTypes);
  const decoT = new Set(lang.decoratorTypes ?? []);
  /** @type {{ line: number, col: number, enclosing: string|null, member?: true, viaOther?: true }[]} */
  const sites = [];
  /** @type {Map<number, [number, number]>} */
  const ids = new Map();
  (function walk(n) {
    if (callT.has(n.type) && calleeName(calleeNode(n)) === name) {
      const c = calleeNode(n);
      const member = c.type === "member_expression" || c.type === "attribute"; // `obj.name()`
      // a receiver other than `this`/`self` (`this.inner.name()`, `super().name()`) is someone else's `name`
      const viaOther = member && !["this", "self"].includes(c.childForFieldName("object")?.text ?? "");
      sites.push({ line: n.startPosition.row, col: n.startPosition.column, enclosing: enclosingDef(n, defT), ...(member && { member }), ...(viaOther && { viaOther }) });
      ids.set(n.id, [c.startIndex, c.endIndex]);
    } else if (decoT.has(n.type)) {
      // a bare `@name` / `@a.name` decorator APPLIES (= calls) `name` at decoration time. Skip the
      // `@name(...)` form — its child is a call node already counted by the branch above (no double).
      const expr = n.namedChild(0);
      if (expr && !callT.has(expr.type) && calleeName(expr) === name) {
        sites.push({ line: n.startPosition.row, col: n.startPosition.column, enclosing: enclosingDef(n, defT) });
        ids.set(n.id, [expr.startIndex, expr.endIndex]);
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i));
  })(tree.rootNode);
  return { sites, ids };
}

/**
 * Confirmed call sites of `name` in a file body: every place `name` is actually CALLED (not merely
 * mentioned in a comment/string), with the enclosing caller symbol. This is the tree-sitter
 * "confirm" step that turns an `rg -w` candidate into a real caller (§7.1 called-by).
 * @param {string} format  "py" | "js" | "ts" | "tsx"
 * @param {string} body    file contents
 * @param {string} name    callee name to confirm
 * @param {{ failed?: boolean }} [status]  set `failed = true` when the file could not be parsed (the `[]` is then
 *   "unknown", not "no calls")
 * @returns {Promise<{ line: number, col: number, enclosing: string|null, member?: true, viaOther?: true }[]>}  line and col are 0-based
 */
export async function callSitesOf(format, body, name, status) {
  const lang = LANGDEFS[format];
  if (!lang) return [];
  let tree;
  try {
    tree = (await parserFor(lang)).parse(body);
  } catch {
    if (status) status.failed = true;
    return [];
  }
  try {
    return confirmWalk(tree, lang, name).sites;
  } finally {
    tree.delete(); // WASM-heap tree: free it (not GC'd)
  }
}

/**
 * {@link callSitesOf} plus a KIND breakdown of the mentions it did NOT confirm, from the SAME parse.
 * `mentions` are the `rg -w` occurrences in this file (`row` 0-based, `col` = UTF-16 offset in the
 * line); each one that is not inside a confirmed call site is classified (see ./mentions.js) and
 * counted in `kinds`. The closing tag of a JSX render of `name` is neither: it is counted in
 * `closingTags` (one render, not two references). Parse failure → `kinds: null, failed: true` (the caller reports those as unclassified).
 * @param {string} format
 * @param {string} body
 * @param {string} name
 * @param {{ row: number, col: number }[]} mentions
 * @returns {Promise<{ sites: { line: number, col: number, enclosing: string|null, member?: true, viaOther?: true }[], kinds: Record<string, number> | null, closingTags?: number, failed?: boolean }>}
 */
export async function callSitesAndMentions(format, body, name, mentions) {
  const lang = LANGDEFS[format];
  if (!lang) return { sites: [], kinds: null };
  let tree;
  try {
    tree = (await parserFor(lang)).parse(body);
  } catch {
    return { sites: [], kinds: null, failed: true };
  }
  try {
    const { sites, ids } = confirmWalk(tree, lang, name);
    const lineStart = [body.charCodeAt(0) === 0xfeff ? 1 : 0]; // rg's columns on line 1 don't count a BOM
    for (let i = 0; i < body.length; i++) if (body.charCodeAt(i) === 10) lineStart.push(i + 1);
    /** @type {Record<string, number>} */
    const kinds = {};
    let closingTags = 0;
    for (const m of mentions) {
      if (m.row >= lineStart.length) continue;
      const idx = lineStart[m.row] + m.col;
      const node = tree.rootNode.descendantForIndex(idx, idx + name.length);
      if (!node) continue;
      let covered = false; // inside a confirmed call/decorator (e.g. the name on a continuation line)
      for (let p = node; p && !covered; p = p.parent) {
        const span = ids.get(p.id);
        if (span && idx >= span[0] && idx < span[1]) covered = true;
        else if (/statement$|declaration$/.test(p.type)) break;
      }
      if (covered) continue;
      const tag = node.parent?.type === "jsx_closing_element" ? node.parent : node.parent?.parent;
      if (tag?.type === "jsx_closing_element" && calleeName(calleeNode(tag)) === name && calleeNode(tag).endIndex === idx + name.length) {
        closingTags++;
        continue;
      }
      const k = classifyMention(node, name, format, body, idx);
      kinds[k] = (kinds[k] ?? 0) + 1;
    }
    return { sites, kinds, closingTags };
  } finally {
    tree.delete();
  }
}

// ---- impact slice 5b: module links (the renamed-alias under-count, §7.2) ----
// A name-only caller sweep cannot see a symbol reached under a DIFFERENT name. moduleLinksOf reads what
// a file takes in (`imports`) and what it hands on (`exports`); the impact resolver chains them
// (def → rename / barrel → consumer call site). Parse-fail-soft to empty (impact is hedged, never a
// hard dependency).

/**
 * @typedef {Object} ModuleLinks
 * @property {{ imported: string, local: string, source: string }[]} imports  one per name brought in:
 *   `imported` is the EXTERNAL name (`"default"` for `import D from`), `local` what the file calls it.
 *   A whole-module take (`import * as ns`, `const m = require()`, Python `import a.b`) is `imported: "*"`.
 * @property {{ local: string, exported: string, source: string|null }[]} exports  `export {local as
 *   exported} [from source]`, `export default x`, `module.exports…`; `export * from` is `"*"`.
 *   Python has none: every module-level import is itself visible to importers.
 */

// `require("./x").foo` / `(await import("./x")).foo` → the call and the one member taken from it. A deeper
// chain (`.a.b`) leaves a member expression as the call, which names no module.
function memberTake(v) {
  if (v?.type !== "member_expression") return { call: v, member: null };
  let call = v.childForFieldName("object");
  while (call?.type === "parenthesized_expression") call = call.namedChild(0);
  return { call, member: v.childForFieldName("property")?.text ?? null };
}

/** @param {any} n  the call a CJS / dynamic import binding comes from → its specifier, or null */
function requireSource(n) {
  const v = n?.type === "await_expression" ? n.namedChild(0) : n;
  if (!isImportCall(v)) return null;
  const arg = v.childForFieldName("arguments")?.namedChild(0);
  return arg?.type === "string" ? stringText(arg) : null;
}

function pyLinks(n, imports) {
  const from = n.type === "import_from_statement" ? n.childForFieldName("module_name") : null;
  for (const c of n.namedChildren) {
    if (from && c.startIndex === from.startIndex) continue;
    const name = c.type === "aliased_import" ? c.childForFieldName("name")?.text : c.type === "dotted_name" ? c.text : null;
    if (!name) continue;
    const local = c.type === "aliased_import" ? c.childForFieldName("alias")?.text ?? name : name;
    if (!from) {
      imports.push({ imported: "*", local, source: name });
      continue;
    }
    const base = from.text;
    imports.push({ imported: name, local, source: base });
    // `from pkg import sub` may be taking a whole submodule
    imports.push({ imported: "*", local, source: base.endsWith(".") ? base + name : `${base}.${name}` });
  }
}

function jsImportLinks(n, imports) {
  const source = esImportSource(n);
  if (!source) return;
  (function scan(m) {
    if (m.type === "import_specifier") {
      const name = m.childForFieldName("name")?.text;
      if (name) imports.push({ imported: name, local: m.childForFieldName("alias")?.text ?? name, source });
    } else if (m.type === "identifier" && m.parent?.type === "import_clause") {
      imports.push({ imported: "default", local: m.text, source });
    } else if (m.type === "namespace_import") {
      imports.push({ imported: "*", local: m.namedChild(0)?.text ?? "", source });
    }
    for (const c of m.namedChildren) scan(c);
  })(n);
}

function jsExportLinks(n, exports) {
  const source = esImportSource(n);
  const clause = n.namedChildren.find((c) => c.type === "export_clause");
  if (clause) {
    for (const spec of clause.namedChildren) {
      const name = spec.childForFieldName("name")?.text;
      if (spec.type === "export_specifier" && name) exports.push({ local: name, exported: spec.childForFieldName("alias")?.text ?? name, source });
    }
    return;
  }
  const kids = Array.from({ length: n.childCount }, (_, i) => n.child(i).type);
  if (source) {
    if (kids.includes("*")) exports.push({ local: "*", exported: "*", source });
    return;
  }
  if (!kids.includes("default") && !kids.includes("=")) return;
  const decl = n.childForFieldName("declaration");
  const v = n.childForFieldName("value") ?? n.namedChildren.find((c) => c.type === "identifier");
  const local = decl?.childForFieldName("name")?.text ?? (v?.type === "identifier" ? v.text : null);
  if (local) exports.push({ local, exported: "default", source: null });
}

// `module.exports = f` / `= { pub: f, g }`, `exports.pub = f`
function cjsExportLinks(n, exports) {
  const left = n.childForFieldName("left");
  const right = n.childForFieldName("right");
  if (left?.type !== "member_expression" || !right) return;
  const whole = left.text === "module.exports";
  if (!whole && !["exports", "module.exports"].includes(left.childForFieldName("object")?.text)) return;
  if (right.type === "identifier") {
    exports.push({ local: right.text, exported: whole ? "default" : left.childForFieldName("property").text, source: null });
  } else if (whole && right.type === "object") {
    for (const c of right.namedChildren) {
      if (c.type === "shorthand_property_identifier") exports.push({ local: c.text, exported: c.text, source: null });
      else if (c.type === "pair" && c.childForFieldName("value")?.type === "identifier") exports.push({ local: c.childForFieldName("value").text, exported: c.childForFieldName("key").text, source: null });
    }
  }
}

/**
 * The import / export links of a file (see {@link ModuleLinks}).
 * @param {string} format  "py" | "js" | "ts" | "tsx"
 * @param {string} body
 * @returns {Promise<ModuleLinks>}
 */
export async function moduleLinksOf(format, body) {
  const lang = LANGDEFS[format];
  /** @type {ModuleLinks} */
  const out = { imports: [], exports: [] };
  if (!lang) return out;
  let tree;
  try {
    tree = (await parserFor(lang)).parse(body);
  } catch {
    return out;
  }
  try {
    // only these node types carry a link. descendantsOfType walks inside WASM and builds JS objects for
    // the matches alone (a JS walk of every node cost seconds per bundle); depth is unchanged, so a
    // `require` or a Python import inside a function body still counts.
    const types = format === "py" ? ["import_statement", "import_from_statement"] : ["import_statement", "export_statement", "assignment_expression", "variable_declarator"];
    for (const n of tree.rootNode.descendantsOfType(types)) {
      if (format === "py") {
        pyLinks(n, out.imports);
      } else if (n.type === "import_statement") {
        jsImportLinks(n, out.imports);
      } else if (n.type === "export_statement") {
        jsExportLinks(n, out.exports);
      } else if (n.type === "assignment_expression") {
        cjsExportLinks(n, out.exports);
      } else if (n.type === "variable_declarator") {
        const { call, member } = memberTake(n.childForFieldName("value"));
        const source = requireSource(call);
        const name = n.childForFieldName("name");
        // `const go = require(x).foo` renames `foo`, exactly as `const { foo: go } = require(x)` does
        if (source && name?.type === "identifier") out.imports.push({ imported: member ?? "*", local: name.text, source });
        else if (source && !member && name?.type === "object_pattern") {
          for (const c of name.namedChildren) {
            if (c.type === "shorthand_property_identifier_pattern") out.imports.push({ imported: c.text, local: c.text, source });
            else if (c.type === "pair_pattern" && c.childForFieldName("value")?.type === "identifier") {
              out.imports.push({ imported: c.childForFieldName("key").text, local: c.childForFieldName("value").text, source });
            }
          }
        }
      }
    }
    return out;
  } finally {
    tree.delete(); // WASM-heap tree: free it (not GC'd)
  }
}
