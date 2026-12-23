// THROWAWAY POC — classify the "silent" unconfirmed mentions of impact().
// Question 1: do mentions that the tree-sitter confirmer did NOT bind (confirmed > 0, mentions > confirmed)
//             occur in meaningful numbers on real repos?
// Question 2: can tree-sitter classify them into kinds (alias/call/member_call/string_key/value_ref/import/
//             definition/comment/docstring + decorator-on-definition) accurately?
// Idea borrowed from sem's completeness.rs. NOT shipped code; reads src/ only.
//
//   node poc/caller-kinds-poc.mjs [outDir]
// Output: <outDir>/results.txt, <outDir>/sample.txt. Scratch dbs live under <outDir>/db and are deleted at the end.

import { execFileSync } from "node:child_process";
import { readFileSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join, relative, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Parser from "web-tree-sitter";
import { LiteCtx } from "../src/index.js";
import { computeImpact, riskBucket } from "../src/impact.js";
import { LANGDEFS, langForExt } from "../src/langdef.js";

const SEED = 20261221;
const PER_REPO = 50;
const SAMPLE_N = 40;
const OUT = process.argv[2] ?? "/tmp/claude-1000/s/410586080829/scratchpad/caller-kinds";
const CONFIRM_FILE_CAP = 300; // mirrors src/impact.js (not exported)
const GRAMMAR_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "grammars");

const ALL_REPOS = [
  { name: "litectx", root: "/home/hamr/PycharmProjects/litectx", include: [".js", ".mjs"], pathspecs: ["src/**/*.js", "src/*.js", "scripts/*.mjs"] },
  { name: "bareagent", root: "/home/hamr/PycharmProjects/bareagent", include: [".js", ".mjs"], pathspecs: ["*.js", "*.mjs"] },
  { name: "aurora", root: "/home/hamr/PycharmProjects/aurora", include: [".py"], pathspecs: ["*.py"] },
  { name: "hol-guard(ts)", root: "/home/hamr/PycharmProjects/hol-guard", include: [".ts"], pathspecs: ["*.ts"] },
];

const ONLY = process.env.ONLY;
const REPOS = ALL_REPOS.filter((r) => !ONLY || r.name.startsWith(ONLY));

// seeded PRNG (mulberry32)
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffled(arr, rand) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---- own parser setup (src's parserFor is module-private; this is the only duplicated bit) ----
await Parser.init();
const parsers = new Map();
async function parserFor(lang) {
  let p = parsers.get(lang.grammar);
  if (!p) {
    p = new Parser();
    p.setLanguage(await Parser.Language.load(join(GRAMMAR_DIR, lang.grammar)));
    parsers.set(lang.grammar, p);
  }
  return p;
}

// ---- rg mentions with columns (same flags as impact.js rgWordMatches, plus submatch offsets) ----
function rgMentions(name, root, include) {
  const globs = include.flatMap((e) => ["-g", `*${e}`]);
  let out = "";
  try {
    out = execFileSync("rg", ["--json", "-F", "-w", ...globs, "--", name, root], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  } catch (e) {
    if (e && typeof e.stdout === "string") out = e.stdout;
  }
  const res = [];
  for (const l of out.split("\n")) {
    if (!l) continue;
    let ev;
    try { ev = JSON.parse(l); } catch { continue; }
    if (ev.type !== "match") continue;
    const abs = ev.data.path.text;
    const lineText = ev.data.lines.text ?? "";
    const subs = (ev.data.submatches || []).map((s) => Buffer.from(lineText).subarray(0, s.start).toString().length);
    res.push({ rel: relative(root, abs), abs, row: ev.data.line_number - 1, cols: subs.length ? subs : [0] });
  }
  return res;
}

// ---- classification ----
const STRINGY = new Set(["string", "string_fragment", "string_content", "template_string", "string_start", "string_end", "escape_sequence", "concatenated_string"]);
const IMPORT_T = new Set(["import_statement", "import_from_statement", "import_specifier", "import_clause", "namespace_import", "aliased_import", "future_import_statement", "named_imports", "import_alias"]);
const EXPORT_T = new Set(["export_specifier", "export_clause"]);
const DEF_T = new Set(["function_declaration", "method_definition", "class_declaration", "function_definition", "class_definition", "interface_declaration", "type_alias_declaration", "abstract_class_declaration", "method_signature", "abstract_method_signature", "public_field_definition", "property_signature", "enum_declaration", "function_signature", "generator_function_declaration", "function_expression", "lexical_declaration"]);
const PARAM_T = new Set(["required_parameter", "optional_parameter", "typed_parameter", "default_parameter", "typed_default_parameter", "formal_parameters", "parameters", "lambda_parameters", "list_splat_pattern", "dictionary_splat_pattern", "rest_pattern", "assignment_pattern"]);
const FN_VALUE_T = new Set(["arrow_function", "function_expression", "function", "lambda", "generator_function"]);
const VALUE_CTX = new Set(["arguments", "argument_list", "array", "list", "tuple", "set", "return_statement", "yield", "yield_expression", "await_expression", "await", "pair", "dictionary", "object", "spread_element", "list_splat", "dictionary_splat", "binary_expression", "binary_operator", "boolean_operator", "comparison_operator", "unary_expression", "not_operator", "ternary_expression", "conditional_expression", "parenthesized_expression", "arrow_function", "lambda", "expression_statement", "if_statement", "while_statement", "return", "keyword_argument", "assignment_expression", "assignment", "variable_declarator", "augmented_assignment_expression", "augmented_assignment", "subscript_expression", "subscript", "as_expression", "satisfies_expression", "non_null_expression", "type_assertion", "typeof_expression", "template_substitution", "interpolation", "for_statement", "for_in_statement", "switch_statement", "switch_case", "with_item", "with_statement", "decorator", "export_statement", "sequence_expression", "new_expression", "call", "call_expression", "assert_statement", "raise_statement", "throw_statement", "delete_statement", "else_clause", "elif_clause", "case_clause", "match_statement", "if_clause", "for_in_clause", "list_comprehension", "generator_expression", "set_comprehension", "dictionary_comprehension", "slice", "named_expression", "program", "module", "statement_block", "block", "class_body", "default_parameter", "required_parameter", "optional_parameter", "typed_default_parameter", "assignment_pattern", "type_arguments", "member_expression", "attribute"]);

function rightmostName(fn) {
  if (!fn) return null;
  if (fn.type === "identifier" || fn.type === "property_identifier") return fn.text;
  if (fn.type === "attribute") return fn.childForFieldName("attribute")?.text ?? null;
  if (fn.type === "member_expression") return fn.childForFieldName("property")?.text ?? null;
  return null;
}
const isFn = (n) => n?.type && FN_VALUE_T.has(n.type);
const same = (a, b) => a && b && a.id === b.id;

/** returns { kind, why } for the mention node `n` (the identifier covering the rg match). */
function classify(n, name, fmt, confirmedRows) {
  // 1. comment / string context
  let strNode = null;
  for (let p = n; p; p = p.parent) {
    if (/comment/.test(p.type)) return { kind: "comment", why: p.type };
    if (p.type === "template_substitution" || p.type === "interpolation") { strNode = null; break; }
    if (STRINGY.has(p.type) && !strNode && (p.type === "string" || p.type === "template_string" || p.type === "concatenated_string")) strNode = p;
    if (p.type === "template_substitution" || p.type === "interpolation") break;
  }
  if (strNode) {
    // reached only if no interpolation separated us from the literal
    const hasSub = (function find(x) { for (let i = 0; i < x.namedChildCount; i++) { const c = x.namedChild(i); if (c.type === "template_substitution" || c.type === "interpolation") return true; } return false; })(strNode);
    let inSub = false;
    for (let p = n; p && p.id !== strNode.id; p = p.parent) if (p.type === "template_substitution" || p.type === "interpolation") inSub = true;
    if (!inSub) {
      const inner = strNode.text.replace(/^[rRbBuUfF]{0,2}("""|'''|"|'|`)/, "").replace(/("""|'''|"|'|`)$/, "").trim();
      const par = strNode.parent;
      if (fmt === "py" && par?.type === "expression_statement" && (par.parent?.type === "module" || par.parent?.type === "block") && par.parent.namedChild(0)?.id === par.id) return { kind: "docstring", why: "py docstring" };
      if (inner === name) return { kind: "string_key", why: `whole literal in ${par?.type}` };
      return { kind: "string_text", why: "name inside longer string" };
    }
  }
  if (n.text !== name) return { kind: "other", why: `node ${n.type} text != name` };

  const p = n.parent;
  const pt = p?.type;
  // 2. imports / re-exports
  for (let a = n; a; a = a.parent) {
    if (IMPORT_T.has(a.type)) return { kind: "import", why: a.type };
    if (EXPORT_T.has(a.type)) return { kind: "export", why: a.type };
    if (a.type === "export_statement" && a.childForFieldName("source")) return { kind: "export", why: "export from" };
    if (/statement$|declaration$|^block$|^program$|^module$/.test(a.type)) break;
  }
  // 3. types
  if (n.type === "type_identifier") return { kind: "type_ref", why: pt };
  for (let a = n; a; a = a.parent) {
    if (a.type === "type" || a.type === "type_annotation" || a.type === "type_arguments" || a.type === "type_parameters") return { kind: "type_ref", why: a.type };
    if (/statement$|declaration$|^block$|^program$|^module$/.test(a.type)) break;
  }
  // 4. inheritance
  if (pt === "class_heritage" || pt === "extends_clause" || pt === "implements_clause" || (pt === "argument_list" && p.parent?.type === "class_definition" && same(p.parent.childForFieldName("superclasses"), p))) return { kind: "inherit", why: pt };
  // 5. decorator expression (not the application itself — that is confirmed)
  if (pt === "decorator") return { kind: "decorator_use", why: "bare @name not confirmed" };
  // 6. definition names
  if (pt && DEF_T.has(pt) && pt !== "lexical_declaration" && same(p.childForFieldName("name"), n)) return { kind: "definition", why: pt };
  if (pt === "variable_declarator") {
    if (same(p.childForFieldName("name"), n)) return isFn(p.childForFieldName("value")) ? { kind: "definition", why: "const fn" } : { kind: "binding", why: "variable name" };
    return { kind: "alias", why: "const x = foo" };
  }
  // 7. parameter bindings
  if (pt && PARAM_T.has(pt)) {
    const v = p.childForFieldName("value");
    if (v && same(v, n)) return { kind: "value_ref", why: "param default" };
    return { kind: "binding", why: "parameter" };
  }
  if (pt === "pair" && same(p.childForFieldName("key"), n)) return { kind: "prop_key", why: "object key" };
  if (n.type === "shorthand_property_identifier") return { kind: "value_ref", why: "shorthand {foo}" };
  if (n.type === "shorthand_property_identifier_pattern") return { kind: "binding", why: "destructure" };
  if (pt === "keyword_argument" && same(p.childForFieldName("name"), n)) return { kind: "kwarg_name", why: "py keyword arg" };
  if (pt === "for_statement" || pt === "for_in_statement" || pt === "for_in_clause") { if (same(p.childForFieldName("left"), n)) return { kind: "binding", why: "loop var" }; }
  if (pt === "as_pattern" || pt === "except_clause" || pt === "catch_clause" || pt === "with_item") { /* fallthrough to value */ }
  // 8. member access: node is the property / attribute
  if ((pt === "member_expression" && same(p.childForFieldName("property"), n)) || (pt === "attribute" && same(p.childForFieldName("attribute"), n))) {
    const q = p.parent;
    const qt = q?.type;
    if ((qt === "call_expression" || qt === "call") && same(q.childForFieldName("function"), p)) return { kind: "member_call", why: "obj.foo(...)" + (confirmedRows.has(q.startPosition.row) ? " (row already confirmed)" : "") };
    if (qt === "new_expression") return { kind: "construct", why: "new a.Foo()" };
    if ((qt === "assignment_expression" || qt === "assignment" || qt === "augmented_assignment_expression" || qt === "augmented_assignment") && same(q.childForFieldName("left"), p)) return { kind: "attr_write", why: "x.foo = ..." };
    if ((qt === "assignment_expression" || qt === "assignment" || qt === "variable_declarator") && same(q.childForFieldName("right") ?? q.childForFieldName("value"), p)) return { kind: "alias", why: "x = Owner.foo" };
    return { kind: "value_ref", why: "obj.foo not called" };
  }
  // 9. node is the object/receiver of a member access
  if ((pt === "member_expression" && same(p.childForFieldName("object"), n)) || (pt === "attribute" && same(p.childForFieldName("object"), n))) {
    const q = p.parent;
    const callee = (q?.type === "call_expression" || q?.type === "call") && same(q.childForFieldName("function"), p);
    return { kind: "receiver", why: callee ? "Foo.bar(...) static/namespace call" : "foo.x property access" };
  }
  // 10. calls
  if ((pt === "call_expression" || pt === "call") && same(p.childForFieldName("function"), n)) return { kind: "call", why: "bare foo(...)" + (confirmedRows.has(p.startPosition.row) ? " (row already confirmed)" : "") };
  if (pt === "new_expression" && same(p.childForFieldName("constructor"), n)) return { kind: "construct", why: "new Foo()" };
  // 11. assignment sides
  if (pt === "assignment_expression" || pt === "assignment" || pt === "augmented_assignment_expression" || pt === "augmented_assignment") {
    if (same(p.childForFieldName("left"), n)) return { kind: "binding", why: "assigned to" };
    if (same(p.childForFieldName("right"), n)) return { kind: "alias", why: "x = foo" };
  }
  if (pt === "arguments" || pt === "argument_list") return { kind: "value_ref", why: "passed as argument" };
  if (pt && VALUE_CTX.has(pt)) return { kind: "value_ref", why: `value in ${pt}` };
  return { kind: "other", why: `identifier in ${pt}` };
}

// decorators on the DEFINITION itself (registry-reached)
function decoratorsOfDef(root, symbol, startRow, endRow) {
  const out = [];
  (function walk(n) {
    if (n.startPosition.row > endRow + 5) return;
    if (n.endPosition.row < startRow - 5) return;
    if ((n.type === "function_definition" || n.type === "class_definition" || n.type === "function_declaration" || n.type === "class_declaration" || n.type === "method_definition" || n.type === "abstract_class_declaration") && n.childForFieldName("name")?.text === symbol) {
      const row = n.startPosition.row;
      if (row >= startRow - 6 && row <= endRow) {
        const decos = [];
        if (n.parent?.type === "decorated_definition") for (const c of n.parent.children) if (c.type === "decorator") decos.push(c);
        for (const c of n.children) if (c.type === "decorator") decos.push(c);
        for (let s = n.previousNamedSibling; s && s.type === "decorator"; s = s.previousNamedSibling) decos.push(s);
        for (const d of decos) out.push(d.text.replace(/^@/, "").replace(/\(.*$/s, "").trim());
      }
    }
    for (let i = 0; i < n.childCount; i++) walk(n.child(i));
  })(root);
  return out;
}

// ---- main ----
const POOL = process.env.POOL === "1";
if (!ONLY && !POOL) rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, "db"), { recursive: true });
const T0 = Date.now();
const lines = [];
const log = (s = "") => { lines.push(s); console.log(s); };
const allClassified = []; // pooled for the grading sample
const rand = rng(SEED);
log(`caller-kinds POC  seed=${SEED}  per-repo=${PER_REPO}  ${new Date().toISOString()}`);

for (const repo of POOL ? [] : REPOS) {
  if (!existsSync(repo.root)) { log(`\n[${repo.name}] root missing — skipped`); continue; }
  const t1 = Date.now();
  const dbPath = join(OUT, "db", `${repo.name.replace(/\W/g, "_")}.db`);
  const ctx = new LiteCtx({ root: repo.root, include: repo.include, pathspecs: repo.pathspecs, dbPath });
  const { files } = await ctx.index();
  const names = ctx.store.db.prepare("SELECT DISTINCT symbol FROM nodes WHERE symbol IS NOT NULL ORDER BY symbol").all().map((r) => r.symbol);
  const sample = shuffled(names, rng(SEED ^ repo.name.length ^ names.length)).slice(0, PER_REPO);
  log(`\n=== ${repo.name}: ${files} files, ${names.length} distinct symbols, sampled ${sample.length} (index ${((Date.now() - t1) / 1000).toFixed(1)}s)`);

  const R = { symbols: 0, withConfirmed: 0, gapSyms: 0, gapMentions: 0, unexplSyms: 0, unexplSymsConf: 0, unexplTotal: 0, bucketLift: 0, zeroConfWithMentions: 0, coveredMultiline: 0, sanityMismatch: 0, decoratedSyms: 0, decoratedLowRef: 0, parseFail: 0 };
  const kinds = {}; const otherWhy = {}; const decoNames = {};
  const perSym = [];

  for (const sym of sample) {
    const imp = await computeImpact(ctx.store, repo.root, repo.include, sym);
    if (!imp) continue;
    R.symbols++;
    const defs = ctx.store.symbolDefs(sym);
    const inOwn = (rel, row) => defs.some((d) => d.path === rel && row >= d.start_line && row <= d.end_line);
    // confirmed rows per file
    const confRows = new Map();
    for (const c of imp.callers) { if (!confRows.has(c.path)) confRows.set(c.path, new Set()); confRows.get(c.path).add(c.line); }
    if (imp.confirmed > 0) R.withConfirmed++;
    if (imp.confirmed > 0 && imp.mentions > imp.confirmed) { R.gapSyms++; R.gapMentions += imp.mentions - imp.confirmed; }
    if (imp.confirmed === 0 && imp.mentions > 0) R.zeroConfWithMentions++;
    if (imp.confirmed > 0 && riskBucket(imp.confirmed) !== imp.risk) R.bucketLift++;

    // mentions replicate impact's accounting (file order from rg, own-def excluded, cap at 300 files)
    const ms = rgMentions(sym, repo.root, repo.include);
    const byFile = new Map();
    let total = 0;
    for (const m of ms) {
      if (inOwn(m.rel, m.row)) continue;
      total += m.cols.length;
      if (!byFile.has(m.rel)) byFile.set(m.rel, { abs: m.abs, items: [] });
      byFile.get(m.rel).items.push(m);
    }
    if (total !== imp.mentions) R.sanityMismatch++;
    const filesInOrder = [...byFile.keys()];
    const capped = new Set(filesInOrder.slice(CONFIRM_FILE_CAP));

    // decorators on own defs
    const decos = [];
    for (const d of defs) {
      const lang = langForExt(extname(d.path).toLowerCase());
      if (!lang) continue;
      try {
        const tree = (await parserFor(lang)).parse(readFileSync(join(repo.root, d.path), "utf8"));
        decos.push(...decoratorsOfDef(tree.rootNode, sym, d.start_line, d.end_line));
        tree.delete();
      } catch { /* counted via none */ }
    }
    if (decos.length) { R.decoratedSyms++; if (imp.refCount <= 2) R.decoratedLowRef++; for (const d of decos) decoNames[d] = (decoNames[d] ?? 0) + 1; }

    let symUnexpl = 0;
    for (const [rel, { abs, items }] of byFile) {
      const rows = confRows.get(rel) ?? new Set();
      const todo = items.flatMap((m) => m.cols.map((c) => ({ m, c }))).filter(({ m }) => !rows.has(m.row));
      if (!todo.length) continue;
      if (capped.has(rel)) {
        for (const { m } of todo) { kinds.file_cap = (kinds.file_cap ?? 0) + 1; symUnexpl++; allClassified.push({ repo: repo.name, sym, rel, row: m.row, kind: "file_cap", why: "beyond 300-file confirm cap" }); }
        continue;
      }
      const lang = langForExt(extname(rel).toLowerCase());
      let src, tree;
      try {
        src = readFileSync(abs, "utf8");
        tree = (await parserFor(lang)).parse(src);
      } catch (e) {
        if (!globalThis.__pf) { globalThis.__pf = 1; console.error("FIRST parse_fail:", rel, String(e && e.stack || e).slice(0, 400)); }
        for (const { m } of todo) { kinds.parse_fail = (kinds.parse_fail ?? 0) + 1; symUnexpl++; R.parseFail++; allClassified.push({ repo: repo.name, sym, rel, row: m.row, kind: "parse_fail", why: "unreadable/unparsable" }); }
        continue;
      }
      const lineStart = [0];
      for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) lineStart.push(i + 1);
      for (const { m, c } of todo) {
        const idx = lineStart[m.row] + c;
        let node = tree.rootNode.descendantForIndex(idx, idx + sym.length);
        // multi-line call whose start row is confirmed: the confirmer DID bind this mention
        let covered = false;
        for (let p = node; p && !covered; p = p.parent) {
          if ((p.type === "call_expression" || p.type === "call") && rows.has(p.startPosition.row) && rightmostName(p.childForFieldName("function")) === sym) covered = true;
          if ((p.type === "decorator") && rows.has(p.startPosition.row)) covered = true;
          if (/statement$|declaration$/.test(p.type)) break;
        }
        if (covered) { R.coveredMultiline++; continue; }
        const r = classify(node, sym, lang.format, rows);
        kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
        if (r.kind === "other") otherWhy[r.why] = (otherWhy[r.why] ?? 0) + 1;
        symUnexpl++;
        allClassified.push({ repo: repo.name, sym, rel, row: m.row, kind: r.kind, why: r.why, abs, confirmedSym: imp.confirmed });
      }
      tree.delete();
    }
    R.unexplTotal += symUnexpl;
    if (symUnexpl > 0) { R.unexplSyms++; if (imp.confirmed > 0) R.unexplSymsConf++; }
    perSym.push({ sym, confirmed: imp.confirmed, mentions: imp.mentions, unexpl: symUnexpl, risk: imp.risk });
  }

  log(`symbols sampled with an Impact result: ${R.symbols}`);
  log(`  confirmed>0: ${R.withConfirmed}`);
  log(`  A1  silent gap (confirmed>0 AND mentions>confirmed): ${R.gapSyms} symbols, ${R.gapMentions} surplus mentions (by counts)`);
  log(`  A1' symbols with >=1 unexplained mention line (confirmed row-set): ${R.unexplSyms} (of which confirmed>0: ${R.unexplSymsConf}); total unexplained mentions: ${R.unexplTotal}`);
  log(`  confirmed==0 && mentions>0 (already hedged today): ${R.zeroConfWithMentions}`);
  log(`  risk bucket raised by mentions over confirmed (confirmed>0): ${R.bucketLift}`);
  log(`  multi-line calls the confirmer DID bind (excluded from unexplained): ${R.coveredMultiline}`);
  log(`  sanity: my mention count != impact.mentions for ${R.sanityMismatch} symbols`);
  log(`  decorated defs: ${R.decoratedSyms} symbols (refCount<=2: ${R.decoratedLowRef}); decorators: ${JSON.stringify(decoNames)}`);
  const tot = Object.values(kinds).reduce((a, b) => a + b, 0);
  log(`  kind distribution (n=${tot}):`);
  for (const [k, v] of Object.entries(kinds).sort((a, b) => b[1] - a[1])) log(`    ${k.padEnd(14)} ${String(v).padStart(6)}  ${((100 * v) / (tot || 1)).toFixed(1)}%`);
  log(`  other/unknown: ${kinds.other ?? 0}  parse_fail: ${kinds.parse_fail ?? 0}  ${Object.keys(otherWhy).length ? "other why: " + JSON.stringify(otherWhy) : ""}`);
  const top = perSym.filter((s) => s.unexpl).sort((a, b) => b.unexpl - a.unexpl).slice(0, 5);
  log(`  top symbols by unexplained: ${top.map((s) => `${s.sym}(${s.unexpl}/${s.mentions}m,${s.confirmed}c)`).join(" ")}`);
  ctx.store.db.close?.();
}

// ---- grading sample: pooled, seeded, with context ----
if (POOL) for (const f of ALL_REPOS) { const jf = join(OUT, `all-classified-${f.name.split("(")[0].replace(/\W/g, "_")}.json`); if (existsSync(jf)) allClassified.push(...JSON.parse(readFileSync(jf, "utf8"))); }
// stratified by repo (equal share each) so the sample is not 100% litectx/bareagent comments+strings
const pick = [];
if (POOL) {
  const names = [...new Set(allClassified.map((x) => x.repo))];
  names.forEach((nm, k) => pick.push(...shuffled(allClassified.filter((x) => x.repo === nm), rng(SEED + 1 + k)).slice(0, Math.ceil(SAMPLE_N / names.length))));
}
const sl = [];
pick.forEach((s, i) => {
  const file = s.abs ?? "";
  let ctxLines = "(no source: " + s.kind + ")";
  if (file) {
    const L = readFileSync(file, "utf8").split("\n");
    const a = Math.max(0, s.row - 1), b = Math.min(L.length - 1, s.row + 1);
    ctxLines = L.slice(a, b + 1).map((t, j) => `${a + j === s.row ? ">>" : "  "} ${String(a + j + 1).padStart(5)}| ${t.slice(0, 200)}`).join("\n");
  }
  sl.push(`#${i + 1} [${s.repo}] symbol=${s.sym} ${s.rel}:${s.row + 1}\n  ASSIGNED: ${s.kind}  (${s.why})\n${ctxLines}\n`);
});
mkdirSync(OUT, { recursive: true });
if (POOL) writeFileSync(join(OUT, "sample.txt"), sl.join("\n"));
log(`\npooled classified mentions: ${allClassified.length}; sample of ${pick.length} written to ${join(OUT, "sample.txt")}`);
log(`runtime ${((Date.now() - T0) / 1000).toFixed(1)}s`);
const tag = ONLY ? "-" + ONLY.replace(/\W/g, "_") : "";
if (!POOL) writeFileSync(join(OUT, `results${tag}.txt`), lines.join("\n") + "\n");
if (!POOL) writeFileSync(join(OUT, `all-classified${tag}.json`), JSON.stringify(allClassified));
rmSync(join(OUT, "db"), { recursive: true, force: true });
