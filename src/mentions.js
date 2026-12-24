// Mention classifier for impact() — "what IS this `rg -w` hit that tree-sitter did not confirm as a
// call?" Every name occurrence the confirm pass leaves unbound is classified from its syntax-tree
// position into a KIND, so impact can say WHY a mention is counted (an import, a callback passed as a
// value, a string key…) instead of leaving it silent. The NOISE_KINDS are left out of refCount and the
// risk bucket; every other kind, and anything unclassified, stays counted (over-count safe, §7.2). Pure node-inspection, no I/O; ported from the
// poc/caller-kinds-poc.mjs classifier (200-symbol sample over 4 repos) with its two known
// misclassifications fixed (CJS `require` destructuring → import; regex / template fragments → noise).

/** Kinds that are NOT code uses — text that merely contains the name. Summarised, not itemised, not counted. */
export const NOISE_KINDS = new Set(["comment", "docstring", "string_text"]);

/** Human label per ACTIONABLE kind, in the order the hedge lists them (most change-relevant first). */
export const KIND_LABELS = {
  value_ref: "passed as a value",
  import: "import",
  export: "export",
  string_key: "string key",
  construct: "constructed",
  receiver: "used as a receiver",
  type_ref: "type reference",
  inherit: "inherited from",
  decorator_use: "decorator",
  alias: "aliased",
  attr_write: "attribute write",
  prop_key: "property key",
  kwarg_name: "keyword argument name",
  binding: "rebinding / shadowing",
  definition: "other definition",
  call: "call not bound",
  member_call: "member call not bound",
  other: "other",
};

const STRING_LITERAL = new Set(["string", "template_string", "concatenated_string"]);
// leaf node types that hold literal TEXT (never an identifier use) — a name found here is noise
const TEXT_LEAF = new Set(["regex_pattern", "regex_flags", "string_fragment", "string_content", "escape_sequence", "string_start", "string_end", "hash_bang_line"]);
const KEYWORD_TOKEN = new Set(["get", "set", "static", "async"]); // accessor/modifier keywords that equal a symbol name
const IMPORT_T = new Set(["import_statement", "import_from_statement", "import_specifier", "import_clause", "namespace_import", "aliased_import", "future_import_statement", "named_imports", "import_alias"]);
const EXPORT_T = new Set(["export_specifier", "export_clause"]);
const DEF_T = new Set(["function_declaration", "method_definition", "class_declaration", "function_definition", "class_definition", "interface_declaration", "type_alias_declaration", "abstract_class_declaration", "method_signature", "abstract_method_signature", "public_field_definition", "property_signature", "enum_declaration", "function_signature", "generator_function_declaration", "function_expression"]);
const PARAM_T = new Set(["required_parameter", "optional_parameter", "typed_parameter", "default_parameter", "typed_default_parameter", "formal_parameters", "parameters", "lambda_parameters", "list_splat_pattern", "dictionary_splat_pattern", "rest_pattern", "assignment_pattern"]);
const FN_VALUE_T = new Set(["arrow_function", "function_expression", "function", "lambda", "generator_function"]);
const ASSIGN_T = new Set(["assignment_expression", "assignment", "augmented_assignment_expression", "augmented_assignment"]);
// a node whose child is a bare identifier used AS A VALUE (read, passed, returned, compared…)
const VALUE_CTX = new Set(["arguments", "argument_list", "array", "list", "tuple", "set", "return_statement", "yield", "yield_expression", "await_expression", "await", "pair", "dictionary", "object", "spread_element", "list_splat", "dictionary_splat", "binary_expression", "binary_operator", "boolean_operator", "comparison_operator", "unary_expression", "not_operator", "ternary_expression", "conditional_expression", "parenthesized_expression", "arrow_function", "lambda", "expression_statement", "if_statement", "while_statement", "return", "keyword_argument", "assignment_expression", "assignment", "variable_declarator", "augmented_assignment_expression", "augmented_assignment", "subscript_expression", "subscript", "as_expression", "satisfies_expression", "non_null_expression", "type_assertion", "typeof_expression", "template_substitution", "interpolation", "for_statement", "for_in_statement", "switch_statement", "switch_case", "with_item", "with_statement", "decorator", "export_statement", "sequence_expression", "new_expression", "call", "call_expression", "assert_statement", "raise_statement", "throw_statement", "delete_statement", "else_clause", "elif_clause", "case_clause", "match_statement", "if_clause", "for_in_clause", "list_comprehension", "generator_expression", "set_comprehension", "dictionary_comprehension", "slice", "named_expression", "program", "module", "statement_block", "block", "class_body", "type_arguments", "member_expression", "attribute"]);

const same = (a, b) => !!a && !!b && a.id === b.id;
const isStatementEdge = (t) => /statement$|declaration$|^block$|^program$|^module$/.test(t);

// `require("x")`, `require("x").y`, `await require…` — the right-hand side of a CJS import binding
export function isRequireValue(v) {
  if (!v) return false;
  if (v.type === "call_expression") return v.childForFieldName("function")?.text === "require";
  if (v.type === "member_expression") return isRequireValue(v.childForFieldName("object"));
  if (v.type === "await_expression") return isRequireValue(v.namedChild(0));
  return false;
}

// is `c` a `require()` / `import()` call
export const isImportCall = (c) => c?.type === "call_expression" && ["require", "import"].includes(c.childForFieldName("function")?.text);

const isSpecifier = (s) => {
  const p = s.parent;
  return (p?.type === "import_statement" || p?.type === "export_statement") && same(p.childForFieldName("source"), s);
};

// does `n` write `name` as an identifier: `name`, `{ name }`, `{ name: a }`, `{ a: name }`, `x.name`
const writesName = (n, name) => (/identifier(_pattern)?$/.test(n.type) && n.text === name) || n.namedChildren.some((c) => writesName(c, name));

// The kind of `s` as the specifier of a `require()` / `import()` call, null when it is not one. The call is
// itself the use of the module (`app.use(require("./auth"))`, `lazy(() => import("./Auth"))`) → "import";
// unless the same assignment writes `name` on its left side (`const auth = …`, `const { auth } = …`,
// `auth = …`), already counted → noise.
const callSpecifierKind = (s, name) => {
  const args = s.parent;
  const call = args?.type === "arguments" ? args.parent : null;
  if (!isImportCall(call)) return null;
  let v = call;
  while (v.parent?.type === "await_expression" || v.parent?.type === "member_expression") v = v.parent;
  const p = v.parent;
  const left = p?.type === "variable_declarator" ? p.childForFieldName("name") : p?.type === "assignment_expression" ? p.childForFieldName("left") : null;
  return left && writesName(left, name) ? "string_text" : "import";
};

// `module.exports`, `module.exports.x`, `exports.x` — the target of a CommonJS export assignment
const isCjsTarget = (t) => t?.type === "member_expression" && (t.text === "module.exports" || ["exports", "module.exports"].includes(t.childForFieldName("object")?.text));

// is `v` what gets exported: `export default v`, `export = v`, `module.exports = v`, `exports.x = v`
const isExportedValue = (v) => {
  const p = v.parent;
  if (p?.type === "export_statement") return true;
  return p?.type === "assignment_expression" && same(p.childForFieldName("right"), v) && isCjsTarget(p.childForFieldName("left"));
};

// the name as an export: the exported value itself, a `{ name }` / `{ k: name }` entry of an exported
// object, or the `name` in `exports.name = …`
const isExportUse = (n) => {
  const p = n.parent;
  if (!p) return false;
  if (isExportedValue(n)) return true;
  if (p.type === "object") return n.type === "shorthand_property_identifier" && isExportedValue(p);
  if (p.type === "pair") return same(p.childForFieldName("value"), n) && isExportedValue(p.parent);
  return p.type === "member_expression" && same(p.childForFieldName("property"), n) && isCjsTarget(p) && same(p.parent?.childForFieldName("left"), p);
};

// Is offset `i` of a `/** … */` comment inside a `{…}` type expression after a tag (`@param {Store}`,
// `@returns {Promise<Impact>}`, `{import("./x.js").Foo}`)? That is the type system, not prose. `{@link x}`
// and quoted text (an import path, a literal type) stay prose.
function inJsDocType(comment, i) {
  if (!comment.startsWith("/**")) return false;
  const open = /@\w+[\s*]*\{/g;
  while (open.exec(comment) && open.lastIndex <= i) {
    let depth = 1;
    for (let j = open.lastIndex; j < i && depth; j++) depth += comment[j] === "{" ? 1 : comment[j] === "}" ? -1 : 0;
    if (depth && comment[open.lastIndex] !== "@" && (comment.slice(open.lastIndex, i).split(/["'`]/).length & 1)) return true;
  }
  return false;
}

// Is the string at `at` a Python forward-reference annotation naming the symbol (`"list[Foo]"`,
// `"Foo | None"`)? The whole content must read as a type expression (names, `.`, `[ ] , |`, quoted
// literals; no two words split by a space alone) with a bracket or pipe, and the name must sit next
// to `[ ] , |`. Prose with a comma or a space stays noise.
function inTypeString(inner, name, body, at) {
  if (!/^[\p{ID_Continue}\s.[\],|'"]+$/u.test(inner) || !/[[|]/.test(inner) || /\p{ID_Continue}\s+\p{ID_Continue}/u.test(inner)) return false;
  let i = at - 1;
  while (body[i] === " ") i--;
  let j = at + name.length;
  while (body[j] === " ") j++;
  return /[[\],|]/.test(body[i] ?? "") || /[[\],|]/.test(body[j] ?? "");
}

/**
 * Classify one unconfirmed mention.
 * @param {any} n       tree-sitter node covering the matched name
 * @param {string} name the symbol
 * @param {string} fmt  "py" | "js" | "ts" | "tsx"
 * @param {string} body the file's source
 * @param {number} at   UTF-16 offset of the matched name in `body`
 * @returns {string}    a key of {@link KIND_LABELS}, or one of {@link NOISE_KINDS}
 */
export function classifyMention(n, name, fmt, body, at) {
  // 1. comment / string text
  let strNode = null;
  for (let p = n; p; p = p.parent) {
    if (/comment/.test(p.type) || p.type === "hash_bang_line") return fmt !== "py" && inJsDocType(p.text, at - p.startIndex) ? "type_ref" : "comment";
    if (p.type === "template_substitution" || p.type === "interpolation") break; // code inside `${…}` — not text
    if (!strNode && STRING_LITERAL.has(p.type)) strNode = p;
  }
  if (strNode) {
    const inner = strNode.text.replace(/^[rRbBuUfF]{0,2}("""|'''|"|'|`)/, "").replace(/("""|'''|"|'|`)$/, "").trim();
    const par = strNode.parent;
    if (fmt === "py" && par?.type === "expression_statement" && (par.parent?.type === "module" || par.parent?.type === "block") && same(par.parent.namedChild(0), par)) return "docstring";
    // a whole-literal match is a name used as a KEY (dispatch table, event name, reflection) — actionable.
    // So is a name joined into a path (`patch("pkg.mod.fn")`, `"pkg.mod:fn"`, `"#save"`) or written as a
    // call (`onclick="save()"`): that is a reference renaming breaks. Prose (space before it) is not.
    // the specifier of a static import names a FILE (`from "./Card"`), which renaming a symbol leaves alone.
    // An inline require()/import() specifier is the only trace of the use, so it counts (§7.2).
    if (inner !== name) {
      if (isSpecifier(strNode)) return "string_text";
      const kind = callSpecifierKind(strNode, name);
      if (kind) return kind;
    }
    if (inner === name || /[.:/#]/.test(body[at - 1] ?? "") || body[at + name.length] === "(") return "string_key";
    return fmt === "py" && inTypeString(inner, name, body, at) ? "string_key" : "string_text";
  }
  if (TEXT_LEAF.has(n.type)) return "string_text"; // regex literal / template fragment: text, not a use
  if (n.text !== name) return "other";
  if (KEYWORD_TOKEN.has(n.type) && n.parent?.type === "method_definition") return "string_text"; // `get`/`set` keyword, not the symbol

  const p = n.parent;
  const pt = p?.type;
  // 2. imports / re-exports (incl. CJS `const {X} = require(…)` / `const X = require(…)`)
  let child = null;
  for (let a = n; a; child = a, a = a.parent) {
    if (IMPORT_T.has(a.type)) return "import";
    if (EXPORT_T.has(a.type)) return "export";
    if (a.type === "export_statement" && a.childForFieldName("source")) return "export";
    // reached the declarator through its NAME side (not through the require(…) arguments)
    if (a.type === "variable_declarator" && same(a.childForFieldName("name"), child) && isRequireValue(a.childForFieldName("value"))) return "import";
    if (isStatementEdge(a.type)) break;
  }
  if (fmt !== "py" && isExportUse(n)) return "export"; // CJS exports / `export default name`
  // 3. types
  if (n.type === "type_identifier") return "type_ref";
  for (let a = n; a; a = a.parent) {
    if (a.type === "type" || a.type === "type_annotation" || a.type === "type_arguments" || a.type === "type_parameters") return "type_ref";
    if (isStatementEdge(a.type)) break;
  }
  // 4. inheritance
  if (pt === "class_heritage" || pt === "extends_clause" || pt === "implements_clause" || (pt === "argument_list" && p.parent?.type === "class_definition" && same(p.parent.childForFieldName("superclasses"), p))) return "inherit";
  // 5. a bare `@name` that the confirm pass did not bind
  if (pt === "decorator") return "decorator_use";
  // 6. declarations / bindings
  if (pt && DEF_T.has(pt) && same(p.childForFieldName("name"), n)) return "definition";
  if (pt === "variable_declarator") {
    if (same(p.childForFieldName("name"), n)) return FN_VALUE_T.has(p.childForFieldName("value")?.type) ? "definition" : "binding";
    return "alias";
  }
  if (pt && PARAM_T.has(pt)) return same(p.childForFieldName("value"), n) ? "value_ref" : "binding";
  if (pt === "pair" && same(p.childForFieldName("key"), n)) return "prop_key";
  if (n.type === "shorthand_property_identifier") return "value_ref"; // `{ foo }`
  if (n.type === "shorthand_property_identifier_pattern") return "binding"; // `const { foo } = obj`
  if (pt === "keyword_argument" && same(p.childForFieldName("name"), n)) return "kwarg_name";
  if ((pt === "for_statement" || pt === "for_in_statement" || pt === "for_in_clause") && same(p.childForFieldName("left"), n)) return "binding";
  // 7. the name is the property of a member access (`obj.foo`)
  if ((pt === "member_expression" && same(p.childForFieldName("property"), n)) || (pt === "attribute" && same(p.childForFieldName("attribute"), n))) {
    const q = p.parent;
    const qt = q?.type;
    if ((qt === "call_expression" || qt === "call") && same(q.childForFieldName("function"), p)) return "member_call";
    if (qt === "new_expression") return "construct";
    if (ASSIGN_T.has(qt) && same(q.childForFieldName("left"), p)) return "attr_write";
    if ((ASSIGN_T.has(qt) || qt === "variable_declarator") && same(q.childForFieldName("right") ?? q.childForFieldName("value"), p)) return "alias";
    return "value_ref";
  }
  // 8. the name is the receiver of a member access (`Foo.bar`)
  if ((pt === "member_expression" && same(p.childForFieldName("object"), n)) || (pt === "attribute" && same(p.childForFieldName("object"), n))) return "receiver";
  // 9. calls / construction
  if ((pt === "call_expression" || pt === "call") && same(p.childForFieldName("function"), n)) return "call";
  if (pt === "new_expression" && same(p.childForFieldName("constructor"), n)) return "construct";
  // 10. assignment sides
  if (ASSIGN_T.has(pt)) {
    if (same(p.childForFieldName("left"), n)) return "binding";
    if (same(p.childForFieldName("right"), n)) return "alias";
  }
  if (pt && VALUE_CTX.has(pt)) return "value_ref"; // incl. argument lists: a callback handed over
  return "other";
}
