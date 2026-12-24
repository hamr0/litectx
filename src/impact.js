// Impact view (slice 5) — "if I change this symbol, what's the blast radius and how risky?"
//
// Computed ON DEMAND (§7.1), never persisted: callees by a tree-sitter walk of the symbol's body,
// callers by an `rg -w` sweep confirmed with tree-sitter. No LSP, ever (§7). The whole view is
// built around the §7.2 asymmetry: OVER-count is safe (over-cautious), UNDER-count is dangerous (a
// false "isolated → safe" breaks hidden consumers). So we may overstate connectivity freely but
// never understate it silently — "isolated / low-risk" only ships HEDGED.
//
// Risk calibration is borrowed from aurora's `lsp_tool` (carry the numbers, not the LSP): bucket on
// max(confirmed callers, external CODE mentions) at thresholds ≤2 / 3–10 / 11+ (ledger §9). Code
// mentions = rg mentions minus comments, docstrings, string text and prose files; anything we
// could not classify stays in (over-count safe).

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, extname, isAbsolute, normalize } from "node:path";
import { isJsTs, langForExt } from "./langdef.js";
import { diffFiles, SKIP_DIRS } from "./indexer.js";
import { analyzeBody, chunkFile, callSitesOf, callSitesAndMentions, moduleLinksOf, moduleConstants, defSpans } from "./chunker.js";
import { NOISE_KINDS, KIND_LABELS } from "./mentions.js";
import { loadTsPaths, specResolvesTo } from "./tsalias.js";
import { buildResolveCtx, resolveImports } from "./edges.js";

/**
 * Thrown when `impact()` cannot run its caller sweep because `ripgrep` (`rg`) is not on PATH.
 *
 * This is deliberately loud rather than a `0-caller` result. The whole view is built on the §7.2
 * asymmetry — over-count safe, under-count dangerous — and a missing `rg` produces the *maximal*
 * under-count: `mentions` and `confirmed` both collapse to 0, `refCount` to 0, `risk` to "low". A
 * silent empty sweep is therefore indistinguishable from a genuine isolation, i.e. the one dangerous
 * error the view exists to prevent. Like {@link import("./index.js").StalePointerError}, we refuse
 * rather than return a confident-looking wrong answer. Fully recoverable: install ripgrep (`rg`).
 */
export class RipgrepMissingError extends Error {
  constructor() {
    super(
      "impact() needs ripgrep (rg) on PATH: the caller sweep can't run, so a 0-caller result would " +
        "be a false isolation — the one dangerous error (§7.2). Install ripgrep (rg) and retry.",
    );
    this.name = "RipgrepMissingError";
    /** @type {string} */
    this.code = "RIPGREP_MISSING";
  }
}

/**
 * Did `rg` fail to SPAWN (never ran), as opposed to running and exiting/crashing? A spawn failure —
 * rg missing (`ENOENT`), not executable (`EACCES`), a broken PATH component (`ENOTDIR`), or blocked
 * by a sandbox (`EPERM`) — is the §7.2-dangerous silent zero and must throw. Node marks EVERY such
 * failure with a `spawnSync` syscall and NO exit signal (the process was never created), which is
 * the robust signal — not an errno whitelist, which misses the rarer never-ran codes. Deliberately
 * excluded (rg DID run → stay a valid-empty / salvage result, never a false "rg is missing"):
 * exit 1 "no matches" and exit 2 crash carry no syscall; an output-overflow kill (`ENOBUFS`) carries
 * a `SIGTERM` signal and partial stdout. (Error shapes verified against `execFileSync`, 2026-07-31.)
 * @param {any} e
 * @returns {boolean}
 */
export function rgSpawnFailed(e) {
  return !!e && typeof e.syscall === "string" && e.syscall.startsWith("spawnSync") && e.signal == null;
}

// sweeps cut off by the output buffer, process-wide; computeImpact compares it before and after its own run
let truncations = 0;

/**
 * Run `rg` and return its stdout. Both impact sweeps route through here so the ENOENT signal cannot
 * be true of one call site and false of the other: a spawn failure throws {@link RipgrepMissingError}
 * (never a silent `[]`), while rg's own exit 1 ("no matches") and a crash-with-partial-stdout stay
 * valid-empty — the throw fires ONLY when rg never ran.
 * @param {string[]} args
 * @param {number} maxBuffer
 * @returns {string} rg's stdout (possibly empty)
 */
function runRg(args, maxBuffer) {
  try {
    return execFileSync("rg", args, { encoding: "utf8", maxBuffer });
  } catch (/** @type {any} */ e) {
    if (rgSpawnFailed(e)) throw new RipgrepMissingError();
    // rg exits 1 on "no matches" (a valid empty) and may leave partial JSON on other non-zero exits;
    // use that stdout if present, else treat as an empty result.
    if (e?.code === "ENOBUFS") truncations++; // the salvaged output is partial: impact() says so
    if (e && typeof e.stdout === "string" && e.stdout) return e.stdout;
    return "";
  }
}

// callee names that are ubiquitous noise even when they happen to collide with an indexed symbol —
// kept SMALL because callees are already filtered to intra-repo definitions (§7.2 over-count safe).
const SKIP_CALLEES = new Set(["constructor", "toString", "valueOf", "__init__", "__call__", "self", "super"]);

// The only extensions whose mentions are prose, not code. Any other file with no grammar (.vue, .svelte,
// .html, .mts … from a custom `include`) may hold real calls, so it is counted as unclassified.
const PROSE_EXT = new Set([".md", ".markdown", ".rst", ".txt"]);

// Confirming callers re-parses each candidate file; bound the work for a pathologically common name.
// Mentions in files past the cap stay counted (unclassified = code), so the cap never lowers the risk
// bucket — only the named caller LIST is cut (and we hedge when it is). Docs files need no parse and
// don't use up the cap.
const CONFIRM_FILE_CAP = 300;

/** `s` as a literal inside a RegExp: a name is never a pattern (a method can be called `"a)b"`) */
const escapeRegExp = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Risk bucket from a reference count. Aurora-validated thresholds (lsp_tool `_calculate_risk`):
 * @param {number} n
 * @returns {"low"|"medium"|"high"}
 */
export function riskBucket(n) {
  if (n <= 2) return "low";
  if (n <= 10) return "medium";
  return "high";
}

/**
 * @typedef {Object} Caller
 * @property {string} path    repo-relative file with a confirmed call
 * @property {number} line    0-based line of the call site
 * @property {string|null} symbol  enclosing caller symbol, or null at module top level
 * @property {string} [alias] when set, the call reaches the symbol under this other name: a renamed
 *   import, a default import or a re-export (5b)
 */

/**
 * @typedef {Object} Impact
 * @property {string} symbol
 * @property {{ path: string, startLine: number, endLine: number }[]} defs  every definition (over-count: all of them)
 * @property {number} refCount    max(confirmed, codeMentions) — the over-count-safe blast radius
 * @property {number} confirmed   tree-sitter-confirmed external call sites
 * @property {number} mentions    external `rg -w` word occurrences, all of them (not all counted in refCount)
 * @property {number} codeMentions  `mentions` minus comments, docstrings, string text and prose files;
 *   string keys, unclassified and unparsable-file mentions stay in (safety floor)
 * @property {"low"|"medium"|"high"} risk
 * @property {number} complexity  cyclomatic-ish (max over defs)
 * @property {Caller[]} callers   confirmed call sites (may be capped — see hedges)
 * @property {string[]} importedBy repo-relative files that import it (incl. via a barrel alias), never the def file; unique, sorted
 * @property {string[]} callees   intra-repo names this symbol calls (unique)
 * @property {string[]} hedges    §7.2 safety caveats; never a silent "isolated"
 */

/**
 * Compute the impact of changing `symbol`. Returns null if the symbol isn't defined in the index
 * (impact answers for YOUR code's symbols; an unknown name has no blast radius to report).
 * @param {import("./store.js").Store} store
 * @param {string} root      absolute repo root
 * @param {string[]} include indexed file extensions (e.g. [".py", ".js"])
 * @param {string} symbol
 * @param {{ file?: string }} [opts]  `file`: repo-relative path — keep only the definition(s) in that file
 *   (null if none there). Callers/mentions stay name-based, so other same-name defs are hedged, never dropped.
 * @returns {Promise<Impact|null>}
 * @throws {RipgrepMissingError} when `rg` is not on PATH — the caller sweep can't run, and a silent
 *   0-caller result would be a §7.2 false isolation (the one dangerous error), so we refuse.
 */
export async function computeImpact(store, root, include, symbol, opts = {}) {
  const truncatedBefore = truncations;
  const { defs: allDefs, stale, untracked } = await currentDefs(store, root, include, symbol);
  // tolerate an absolute or ./-prefixed path; defs are stored repo-relative
  const file = opts.file ? normalize(isAbsolute(opts.file) ? relative(root, opts.file) : opts.file) : null;
  let defs = file ? allDefs.filter((d) => d.path === file) : allDefs;
  if (!defs.length) {
    // no def-node (at all, or in the picked file): a module-level constant may still declare the name
    const constants = await constantDefs(store, root, include, symbol);
    defs = file ? constants.filter((d) => d.path === file) : constants;
    if (!defs.length) return null;
    allDefs.push(...(file ? constants.filter((d) => !allDefs.some((a) => a.path === d.path)) : constants));
  }

  // every same-name def is a definition, not a usage — also the ones the `file` pick left out
  const ownSpans = await definitionSpans(root, symbol, allDefs);
  // `this.inner.name()` / `super().name()` inside a same-named def calls someone ELSE's: delegation, not
  // recursion. Only `name()`, `this.name()` and `self.name()` are self-recursion (tree walks over-count: safe).
  const inOwnDef = (relPath, row, col, member = false, viaOther = false) =>
    !viaOther &&
    (ownSpans.get(relPath) ?? []).some(
      (s) =>
        !(member && s.bound) &&
        (row > s.startRow || (row === s.startRow && col >= s.startCol)) &&
        (row < s.endRow || (row === s.endRow && col < s.endCol)),
    );

  // ---- callees + complexity: tree-sitter walk of each def body (§7.1, no rg) ----
  const known = store.allSymbolNames();
  /** @type {Set<string>} */
  const callees = new Set();
  let complexity = 0;
  for (const d of defs) {
    const a = await analyzeBody(d.format, d.body);
    complexity = Math.max(complexity, a.complexity);
    for (const c of a.calls) if (c !== symbol && !SKIP_CALLEES.has(c) && known.has(c)) callees.add(c);
  }

  // ---- callers: rg -w sweep → tree-sitter confirm (§7.1 called-by) ----
  const extra = missedByRg(store, root, include);
  const matches = rgWordMatches(symbol, root, include, extra); // [{ rel, abs, line, count }]
  let mentions = 0;
  /** @type {Map<string, { abs: string, lines: number[], positions: { row: number, col: number }[] }>} */
  const byFile = new Map();
  for (const m of matches) {
    // the definition itself is not a usage
    const cols = m.cols.filter((c, i) => !inOwnDef(m.rel, m.line, c, m.members[i], m.others[i]));
    if (!cols.length) continue;
    mentions += cols.length;
    const positions = cols.map((col) => ({ row: m.line, col }));
    const e = byFile.get(m.rel);
    if (e) {
      e.lines.push(m.line);
      e.positions.push(...positions);
    } else byFile.set(m.rel, { abs: m.abs, lines: [m.line], positions });
  }

  /** @type {Caller[]} */
  const callers = [];
  const hedges = [];
  if (stale.length) hedges.push(`index is stale for ${stale.join(", ")} — definitions read from disk; run index`);
  // indexing never takes an untracked file, so "run index" alone would leave this standing
  if (untracked.length) hedges.push(`not tracked by git: ${untracked.join(", ")} — definitions read from disk; only git-tracked files are indexed (new file: git add, then run index; ignored files, submodules and nested repos stay unindexed)`);
  const otherDefs = allDefs.filter((d) => !defs.includes(d));
  if (otherDefs.length) {
    const paths = [...new Set(otherDefs.map((d) => d.path))].join(", ");
    hedges.push(`${otherDefs.length} other definition(s) named ${symbol} (${paths}) — some callers may be theirs`);
  } else if (defs.length > 1) {
    const paths = [...new Set(defs.map((d) => d.path))].join(", ");
    hedges.push(`${defs.length} definitions named ${symbol} (${paths}) — callers are counted across all of them; pass a file to pick one`);
  }
  /** @type {Set<string>} files that could not be parsed: mentions counted, calls not confirmed */
  const unparsed = new Set();
  /** @type {Set<string>} files that import `symbol` (an `import` mention, or reached via a barrel alias) */
  const importers = new Set();
  // sorted: which files fall past the cap must not depend on rg's parallel output order
  const candidateFiles = [...byFile.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  let codeFiles = 0;
  // unconfirmed mentions, by syntactic kind; the NOISE_KINDS among them are not counted in refCount
  /** @type {Record<string, number>} */
  const kinds = {};
  // mentions we could not classify: files past the cap, unreadable, or unparsable
  let unclassified = 0;
  // `</Widget>` mentions: the same render as its opening tag, so not a second reference
  let closingTags = 0;
  // mentions in prose files (PROSE_EXT): not a call site
  const docs = { n: 0, exts: new Set() };
  for (const [rel, { abs, positions }] of candidateFiles) {
    const ext = extname(rel).toLowerCase();
    if (PROSE_EXT.has(ext)) {
      docs.n += positions.length;
      docs.exts.add(ext);
      continue;
    }
    const lang = langForExt(ext);
    if (!lang) {
      unclassified += positions.length;
      continue;
    }
    if (++codeFiles > CONFIRM_FILE_CAP) {
      unclassified += positions.length;
      continue;
    }
    let body;
    try {
      body = readFileSync(abs, "utf8");
    } catch {
      unclassified += positions.length;
      continue;
    }
    const r = await callSitesAndMentions(lang.format, body, symbol, positions);
    if (r.kinds) for (const [k, c] of Object.entries(r.kinds)) kinds[k] = (kinds[k] ?? 0) + c;
    else unclassified += positions.length;
    if (r.failed) unparsed.add(rel);
    closingTags += r.closingTags ?? 0;
    if (r.kinds?.import) importers.add(rel);
    for (const site of r.sites) {
      const col = site.col - (site.line === 0 && body.charCodeAt(0) === 0xfeff ? 1 : 0); // as rg counts it
      if (inOwnDef(rel, site.line, col, site.member, site.viaOther)) continue; // self-recursion isn't an external consumer
      callers.push({ path: rel, line: site.line, symbol: site.enclosing });
    }
  }

  if (codeFiles > CONFIRM_FILE_CAP) {
    hedges.push(`caller list capped at ${CONFIRM_FILE_CAP} files (${codeFiles} code files mention it); mentions past the cap stay counted in the risk`);
  }

  // ---- §7.2 slice 5b: callers that reach `symbol` under another name (renamed or default import,
  // renamed export, barrel). A name-only sweep can't see these — the crux false-isolation mode. Adds
  // callers only (over-count safe); attributes each to the name it travelled under. ----
  // every file that writes the name, its own def included: an aliased import can sit inside a wrapper's body
  const mentioning = [...new Set(matches.map((m) => m.rel))];
  const aliasCalls = await aliasCallers(store, root, include, extra, symbol, defs, mentioning, importers, unparsed);
  for (const c of aliasCalls) callers.push(c);

  await graphImporters(store, root, symbol, defs, byFile, importers);

  const confirmed = callers.length;
  // Subtract only what we positively classified as noise, so anything unknown stays counted.
  let noise = 0;
  for (const [k, c] of Object.entries(kinds)) if (NOISE_KINDS.has(k)) noise += c;
  const codeMentions = mentions - noise - docs.n - closingTags;
  const notCounted = [
    noise ? `${noise} in comments/strings` : "",
    docs.n ? `${docs.n} in docs (${[...docs.exts].sort().join(" ")})` : "",
  ].filter(Boolean).join(", ");
  // Over-count-safe blast radius: the larger of the two signals (aurora's max(used_by, text)).
  const refCount = Math.max(confirmed, codeMentions);
  const risk = riskBucket(refCount);

  // A symbol reachable only under a re-export alias would otherwise read as isolated — surface the
  // rename so the (now non-zero) blast radius is explainable, not a mystery (§7.2 never-silent).
  if (aliasCalls.length) {
    const names = [...new Set(aliasCalls.map((c) => c.alias))].join(", ");
    hedges.push(`reached under other name(s) ${names} (renamed import or re-exported alias) — ${aliasCalls.length} such caller(s) a name-only search would miss (§7.2)`);
  }

  // ---- §7.2 safety net: never a silent "isolated" ----
  // Code mentions the confirm pass did not bind are counted in refCount (over-count, safe) — say WHAT
  // they are, also when other callers WERE confirmed (else 28/200 sampled risk buckets rose silently).
  const hedge = unconfirmedHedge(kinds, unclassified, notCounted);
  if (hedge) hedges.push(hedge);
  else if (notCounted && refCount) hedges.push(`(not counted: ${notCounted})`); // else it'd vanish unexplained
  if (unparsed.size) {
    const list = [...unparsed].sort();
    const shown = list.slice(0, 5).join(", ") + (list.length > 5 ? `, +${list.length - 5} more` : "");
    hedges.push(`${list.length} file(s) couldn't be parsed (${shown}) — their mentions are counted but calls not confirmed`);
  }
  const classes = await constructedClasses(root, symbol, defs);
  if (classes) {
    const names = classes.length ? classes.join(", ") : "its class";
    hedges.push(`constructors are called through their class — run impact on the class name (${names})`);
  }
  if (refCount === 0 && !classes) {
    // The only dangerous act is a false "isolated". Hedge every such verdict (§7.2). A whole-literal
    // string (reflection / dynamic dispatch) is a code mention and can't reach here; comment, longer
    // string and docs mentions can, so the hedge names them.
    if (looksExternallyReachable(symbol, defs)) {
      hedges.push(`exported / public name — external consumers aren't statically visible`);
    }
    const found = notCounted
      ? `no code references; ${mentions} mention(s) only in comments/docs (not counted: ${notCounted})`
      : "no references found outside its definition";
    hedges.push(`${found} — review candidate, NOT a confirmed isolation (§7.2)`);
  }

  if (truncations > truncatedBefore) {
    hedges.push("caller sweep output was truncated (too many matches) — callers and counts are a floor, the risk may be higher (§7.2)");
  }

  return {
    symbol,
    defs: defs.map((d) => ({ path: d.path, startLine: d.start_line, endLine: d.end_line })),
    refCount,
    confirmed,
    mentions,
    codeMentions,
    risk,
    complexity,
    callers,
    importedBy: [...importers].filter((p) => !defs.some((d) => d.path === p)).sort(),
    callees: [...callees].sort(),
    hedges,
  };
}

/**
 * The exact spans of `defs` per file, read from disk (stored rows carry lines only). A file that can't be
 * read or parsed has none, so its mentions are all counted (over-count safe). A span is `bound` when the
 * def is a function bound to a name (`const save = () => api.save()`): often a wrapper, so a `.save` inside
 * it is someone else's `save`, and member accesses there stay counted.
 * @param {string} root
 * @param {string} symbol
 * @param {{ path: string, format: string, node_type: string, start_line: number, end_line: number }[]} defs
 * @returns {Promise<Map<string, (import("./chunker.js").Span & { bound: boolean })[]>>}
 */
async function definitionSpans(root, symbol, defs) {
  /** @type {Map<string, (import("./chunker.js").Span & { bound: boolean })[]>} */
  const out = new Map();
  for (const path of new Set(defs.map((d) => d.path))) {
    let body;
    try {
      body = readFileSync(join(root, path), "utf8").replace(/^\uFEFF/, ""); // rg's columns don't count a BOM
    } catch {
      continue;
    }
    const own = defs.filter((d) => d.path === path);
    const { format } = own[0];
    out.set(
      path,
      own.some((d) => d.node_type === "constant")
        ? (await moduleConstants(format, body, symbol)).map((c) => ({ ...c.span, bound: false }))
        : await defSpans(format, body, symbol),
    );
  }
  return out;
}

const CONSTRUCTOR_NAMES = new Set(["__init__", "__new__", "constructor"]);
const CLASS_TYPES = new Set(["class_definition", "class_declaration", "abstract_class_declaration"]);

/**
 * A constructor is never called by its own name, so no callers of it means nothing: name the classes to
 * ask about instead. `null` when `symbol` is not a constructor of anything.
 * @param {string} root
 * @param {string} symbol
 * @param {{ path: string, node_type: string, start_line: number, end_line: number }[]} defs
 * @returns {Promise<string[]|null>} enclosing class names (empty when every such class is anonymous)
 */
async function constructedClasses(root, symbol, defs) {
  if (!CONSTRUCTOR_NAMES.has(symbol)) return null;
  const names = new Set();
  let found = false;
  for (const path of new Set(defs.map((d) => d.path))) {
    let chunks;
    try {
      chunks = await chunkFile(path, readFileSync(join(root, path), "utf8"));
    } catch {
      continue; // gone or unreadable: nothing to name
    }
    for (const d of defs.filter((d) => d.path === path)) {
      // the innermost class around the def
      const cls = chunks
        .filter((c) => CLASS_TYPES.has(c.nodeType) && c.startLine <= d.start_line && c.endLine >= d.end_line)
        .sort((a, b) => b.startLine - a.startLine)[0];
      if (!cls && d.node_type !== "method_definition") continue; // a plain function that shares the name
      found = true;
      if (cls?.symbol) names.add(cls.symbol);
    }
  }
  return found ? [...names].sort() : null;
}

/**
 * The definitions of `symbol` as the files read NOW. Stored line ranges go stale with the first edit, and
 * callers come from disk: a shifted def range would swallow real callers as "own def". So a changed file
 * is re-chunked in memory and its stored rows replaced. Read-only: nothing is written or indexed.
 * @param {import("./store.js").Store} store
 * @param {string} root
 * @param {string[]} include
 * @param {string} symbol
 * @returns {Promise<{ defs: ReturnType<import("./store.js").Store["symbolDefs"]>, stale: string[], untracked: string[] }>}
 *   `stale`: the files whose definitions were replaced or dropped and an index pass would pick up;
 *   `untracked`: those git does not track, which no index pass takes
 */
async function currentDefs(store, root, include, symbol) {
  let defs = store.symbolDefs(symbol).filter((d) => fmtOf(d.path)); // a markdown heading is not a definition
  const indexed = store.loadIndex();
  const paths = [...indexed.keys()].filter((p) => fmtOf(p));
  const changed = new Map(diffFiles(root, paths, indexed).upserts.map((u) => [u.path, u.body]));
  for (const d of defs) if (fmtOf(d.path) && !existsSync(join(root, d.path))) changed.set(d.path, "");
  /** @type {Set<string>} */
  const stale = new Set();
  const read = async (/** @type {string} */ path, /** @type {string} */ body) => {
    if (!body.includes(symbol)) return; // it cannot define the name: spare the parse
    for (const c of await chunkFile(path, body)) {
      if (c.symbol !== symbol) continue;
      defs.push({ path, format: /** @type {string} */ (fmtOf(path)), node_type: c.nodeType, start_line: c.startLine, end_line: c.endLine, body: c.text });
      stale.add(path);
    }
  };
  for (const [path, body] of changed) {
    if (defs.some((d) => d.path === path)) stale.add(path);
    defs = defs.filter((d) => d.path !== path);
    await read(path, body);
  }
  // a file written since the last index may define it too, whether or not the name is already known
  if (indexed.size) {
    const known = defs.length > 0;
    for (const path of rgListFiles(symbol, root, include, [], true).sort()) {
      if (indexed.has(path) || !fmtOf(path)) continue;
      // beside indexed definitions, build output the indexer would never take is not another one
      if (known && path.split("/").some((dir) => SKIP_DIRS.has(dir))) continue;
      try {
        await read(path, readFileSync(join(root, path), "utf8"));
      } catch {
        // gone again
      }
    }
  }
  defs.sort((a, b) => (a.path === b.path ? a.start_line - b.start_line : a.path < b.path ? -1 : 1));
  const untracked = untrackedAmong(root, [...stale].filter((p) => !indexed.has(p)));
  return { defs, stale: [...stale].filter((p) => !untracked.includes(p)).sort(), untracked: untracked.sort() };
}

/**
 * Which of `paths` git does not track. Empty when there is nothing to ask about (no git call) or `root` is
 * not in a git work tree (indexing walks it, so every file there can be indexed).
 * @param {string} root
 * @param {string[]} paths  root-relative
 * @returns {string[]}
 */
function untrackedAmong(root, paths) {
  if (!paths.length) return [];
  try {
    const out = execFileSync("git", ["-c", "core.fsmonitor=false", "--literal-pathspecs", "-C", root, "ls-files", "-z", "--", ...paths], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const tracked = new Set(out.split("\0"));
    return paths.filter((p) => !tracked.has(p));
  } catch {
    return [];
  }
}

/**
 * `symbol` has no def-node (at all, or in the picked file): look for it as a module-level constant, on demand, in the indexed files
 * that mention it. Def rows shaped like {@link import("./store.js").Store#symbolDefs}.
 * @param {import("./store.js").Store} store
 * @param {string} root
 * @param {string[]} include
 * @param {string} symbol
 */
async function constantDefs(store, root, include, symbol) {
  /** @type {{ path: string, format: string, node_type: string, start_line: number, end_line: number, body: string }[]} */
  const out = [];
  if (!/^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(symbol)) return out; // not a name a declaration can bind
  const indexed = store.loadIndex();
  for (const path of rgListFiles(symbol, root, include, missedByRg(store, root, include)).sort()) {
    const format = fmtOf(path);
    if (!format || !indexed.has(path)) continue;
    let body;
    try {
      body = readFileSync(join(root, path), "utf8");
    } catch {
      continue;
    }
    for (const c of await moduleConstants(format, body, symbol)) {
      out.push({ path, format, node_type: "constant", start_line: c.startLine, end_line: c.endLine, body: c.text });
    }
  }
  return out;
}

/**
 * The one hedge explaining mentions that are counted but not confirmed as calls (import / export lines
 * worded apart), or null when there is
 * none (comment/string/docs noise is not counted; a symbol with nothing but noise gets the zero-refs
 * hedge instead).
 * @param {Record<string, number>} kinds  unconfirmed mentions by kind
 * @param {number} unclassified           mentions in files we could not classify (cap / unreadable)
 * @param {string} notCounted             summary of the noise left out of refCount, "" if none
 * @returns {string|null}
 */
function unconfirmedHedge(kinds, unclassified, notCounted) {
  // import / export lines are expected, not a doubt: said apart from what needs a look
  const lines = (kinds.import ?? 0) + (kinds.export ?? 0);
  let actionable = 0;
  for (const [k, c] of Object.entries(kinds)) if (!NOISE_KINDS.has(k)) actionable += c;
  const total = actionable - lines + unclassified;
  if (total + lines === 0) return null;
  const parts = Object.keys(KIND_LABELS)
    .filter((k) => kinds[k] && k !== "import" && k !== "export")
    .map((k) => `${kinds[k]} ${KIND_LABELS[k]}`);
  // kinds not in the label table (defensive: a new kind must never vanish from the count)
  for (const k of Object.keys(kinds)) if (!NOISE_KINDS.has(k) && !(k in KIND_LABELS)) parts.push(`${kinds[k]} ${k}`);
  if (unclassified) parts.push(`${unclassified} not classified (no parser for the file type, unreadable, or beyond the ${CONFIRM_FILE_CAP}-file confirm cap)`);
  const tail = notCounted ? ` (not counted: ${notCounted})` : "";
  if (!total) return `${lines} import/export mention(s), not calls — counted in the risk (§7.2)${tail}`;
  const also = lines ? `; plus ${lines} import/export mention(s), also counted` : "";
  return `${total} mention(s) couldn't be confirmed as calls: ${parts.join(", ")} — counted, not dropped (§7.2)${also}${tail}`;
}

/**
 * Which files under `root` a sweep walks: the indexed extensions, hidden dirs included (`.github/scripts`
 * holds real callers); `.gitignore` still applies, so untracked build output and node_modules stay out.
 * @param {string[]} include
 * @param {string} root
 * @returns {string[]} rg args
 */
function rgScope(include, root) {
  // outside git there is no .gitignore to keep installed packages out
  const skip = existsSync(join(root, ".git")) ? [".git", ".venv"] : [".git", ".venv", "node_modules"];
  return ["--hidden", ...include.flatMap((e) => ["-g", `*${e}`]), ...skip.flatMap((d) => ["-g", `!${d}`])];
}

/**
 * Indexed files the walk above would not reach — tracked but matched by an ignore rule (`git add -f`).
 * The index is the list of files that count, so these are handed to rg by name (explicit paths bypass
 * ignore rules).
 * @param {import("./store.js").Store} store
 * @param {string} root
 * @param {string[]} include
 * @returns {string[]} absolute paths
 */
function missedByRg(store, root, include) {
  const out = runRg(["--files", "--null", ...rgScope(include, root), "--", root], 64 * 1024 * 1024);
  const walked = new Set(out.split("\0").filter(Boolean).map((p) => relative(root, p)));
  const missed = [];
  for (const p of store.loadIndex().keys()) {
    if (walked.has(p) || !include.includes(extname(p).toLowerCase())) continue;
    const abs = join(root, p);
    try {
      if (lstatSync(abs).isFile()) missed.push(abs); // not a symlink: its target is swept already
    } catch {
      // deleted since the last index
    }
  }
  return missed;
}

/**
 * One rg search over the walk plus the {@link missedByRg} files, batched to stay under the argv limit.
 * @param {string[]} flags
 * @param {string} pattern
 * @param {string} root
 * @param {string[]} include
 * @param {string[]} extra
 * @param {number} maxBuffer
 * @returns {string} concatenated stdout
 */
function rgSweep(flags, pattern, root, include, extra, maxBuffer) {
  let out = runRg([...flags, ...rgScope(include, root), "--", pattern, root], maxBuffer);
  for (let i = 0; i < extra.length; ) {
    const batch = [];
    for (let size = 0; i < extra.length && size < 100_000; i++) {
      batch.push(extra[i]);
      size += Buffer.byteLength(extra[i]) + 1;
    }
    out += runRg([...flags, "--", pattern, ...batch], maxBuffer);
  }
  return out;
}

/**
 * `rg -F -w --json` for whole-word occurrences of `name`, scoped to the indexed extensions.
 * @param {string} name
 * @param {string} root
 * @param {string[]} include
 * @param {string[]} extra
 * @returns {{ rel: string, abs: string, line: number, cols: number[], members: boolean[], others: boolean[] }[]}  `members[i]`: hit i follows a
 *   `.`; `others[i]`: that `.` follows something other than `this` / `self`
 */
function rgWordMatches(name, root, include, extra) {
  const out = rgSweep(["--json", "-F", "-w"], name, root, include, extra, 128 * 1024 * 1024);
  /** @type {{ rel: string, abs: string, line: number, cols: number[], members: boolean[], others: boolean[] }[]} */
  const res = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type !== "match") continue;
    const abs = ev.data.path.text;
    // rg reports each match's BYTE offset in the line; tree-sitter indexes UTF-16 — convert
    const lineText = ev.data.lines?.text ?? "";
    const cols = (ev.data.submatches || []).map((/** @type {{ start: number }} */ sm) => Buffer.from(lineText).subarray(0, sm.start).toString().length);
    res.push({
      rel: relative(root, abs),
      abs,
      line: ev.data.line_number - 1,
      cols: cols.length ? cols : [0],
      members: cols.map((c) => lineText[c - 1] === "."),
      others: cols.map((c) => {
        const before = lineText.slice(Math.max(0, c - 80), c);
        // `a.self.` is not `self`; `...this.` (spread) is `this`
        return /\??\.$/.test(before) && !/(?<![\w$]|(?<!\.\.)\.)(this|self)\??\.$/.test(before);
      }),
    });
  }
  return res;
}

/**
 * Callers that reach `symbol` under another name. Everything on demand, tree-sitter + rg (no LSP, §7):
 *  - `import { symbol as x }` / `from m import symbol as x` / `const { symbol: x } = require()`: `x` is
 *    confirmed in that file, whatever `m` resolves to;
 *  - a worklist of "file F exposes the def as N", seeded by each def file (its own name, `export { symbol
 *    as y }`, `export default`, `module.exports`): consumers whose import of N resolves to F are confirmed
 *    under their local name, and barrels / Python modules that pass it on are followed. Resolution is
 *    required here, so an unrelated `default` or same-named export is never miscredited.
 * Returns added callers, each tagged with the name; empty unless a rename exists.
 * @param {import("./store.js").Store} store
 * @param {string} root
 * @param {string[]} include
 * @param {string[]} extra   indexed files `rg` must be given by name ({@link missedByRg})
 * @param {string} symbol
 * @param {{ path: string, format: string, node_type: string, body: string }[]} defs
 * @param {string[]} mentioning   files that mention `symbol`, inside its own defs too
 * @param {Set<string>} importers  filled with the files the symbol passes through or is imported into
 * @param {Set<string>} unparsed   filled with files whose call confirmation failed to parse
 * @returns {Promise<Caller[]>}
 */
async function aliasCallers(store, root, include, extra, symbol, defs, mentioning, importers, unparsed) {
  const code = defs.filter((d) => isJsTs(d.format) || d.format === "py");
  if (!code.length) return [];
  const tsPaths = loadTsPaths(root);
  const rctx = buildResolveCtx([...store.loadIndex().keys()]);

  /** @type {Map<string, { fmt: string, body: string, links?: Promise<import("./chunker.js").ModuleLinks> } | null>} */
  const cache = new Map();
  const load = (/** @type {string} */ rel) => {
    let f = cache.get(rel);
    if (f === undefined) {
      const fmt = fmtOf(rel);
      f = null;
      try {
        // not a symlink: its target is swept already, and reading both would count each call twice
        if (fmt && !lstatSync(join(root, rel)).isSymbolicLink()) f = { fmt, body: readFileSync(join(root, rel), "utf8") };
      } catch {
        // deleted or unreadable: nothing to follow
      }
      cache.set(rel, f);
    }
    return f;
  };
  // parsed once per file, and only for a file whose text says it can matter
  const linksOf = (/** @type {NonNullable<ReturnType<typeof load>>} */ f) => (f.links ??= moduleLinksOf(f.fmt, f.body));

  const resolves = (/** @type {string} */ from, /** @type {string} */ fmt, /** @type {string} */ source, /** @type {string} */ target) => {
    if (fmt !== "py") return specResolvesTo(from, source, target, tsPaths);
    // `from . import x` names the package itself, which recall's resolver leaves alone
    if (/^\.+$/.test(source)) return target === join(dirname(from), "../".repeat(source.length - 1), "__init__.py");
    return resolveImports("py", from, [source], rctx).includes(target);
  };

  /** @type {Map<string, Map<string, boolean>>} file → local name to confirm → member calls only */
  const confirm = new Map();
  const want = (/** @type {string} */ rel, /** @type {string} */ name, member = false) => {
    if (name === symbol || !name) return; // the name sweep already covers it
    const names = confirm.get(rel) ?? new Map();
    names.set(name, member && (names.get(name) ?? true));
    confirm.set(rel, names);
  };

  /** @type {[string, string][]} [file, name it exposes the def under] */
  const queue = [];
  const seen = new Set();
  const expose = (/** @type {string} */ file, /** @type {string} */ name) => {
    // a Python module passing the name on unchanged adds nothing: `import symbol as x` is caught directly
    if (name === symbol && file.endsWith(".py")) return;
    const key = `${file}\0${name}`;
    if (!seen.has(key)) {
      seen.add(key);
      queue.push([file, name]);
    }
  };
  // methods and nested defs cannot be imported by name, so they seed nothing
  for (const d of code.filter((d) => d.node_type !== "method_definition" && !/^[ \t]/.test(d.body))) {
    expose(d.path, symbol);
    const f = load(d.path);
    for (const e of f ? (await linksOf(f)).exports : []) if (!e.source && e.local === symbol) expose(d.path, e.exported);
  }
  // `f as g`, `{ f: g }`, or `require("m").f`
  const word = escapeRegExp(symbol);
  const renamed = new RegExp(`(?<![\\w$])${word}(\\s+as\\s|\\s*:)|(require|import)\\s*\\([^()]*\\)[\\s)]*\\??\\.\\s*${word}(?![\\w$])`);
  for (const rel of mentioning) {
    const f = load(rel);
    if (!f || !renamed.test(f.body)) continue;
    for (const b of (await linksOf(f)).imports) {
      if (b.imported !== symbol) continue;
      want(rel, b.local);
      if (f.fmt === "py") expose(rel, b.local); // a package `__init__` handing on the new name
    }
  }

  /** @type {Map<string, string[]>} exposing file → files that import it by path */
  const near = new Map();
  /** @type {Map<string, string[]>} exposed name → files that write it (path aliases name no stem) */
  const writing = new Map([[symbol, mentioning]]);
  // whole-identifier test: a bundle exports under one-letter names, which a substring finds everywhere
  const words = new Map();
  const writes = (/** @type {string} */ body, /** @type {string} */ name) => {
    let re = words.get(name);
    if (!re) words.set(name, (re = new RegExp(`(?<![$\\p{ID_Continue}])${escapeRegExp(name)}(?![$\\p{ID_Continue}])`, "u")));
    return body.includes(name) && re.test(body);
  };
  const consumers = (/** @type {string} */ file, /** @type {string} */ name) => {
    if (name !== "default" && !writing.has(name)) writing.set(name, rgListFiles(name, root, include, extra, true));
    let list = near.get(file);
    if (!list) {
      let stem = basename(file).replace(/\.[^.]+$/, ""); // "src/widget-impl.ts" → "widget-impl"
      if (stem === "index" || stem === "__init__") stem = basename(dirname(file));
      const named = stem === "." ? [] : rgListFiles(stem, root, include, extra);
      // the import graph finds `from "."`, which names no stem
      list = [...named, ...store.related(file, { dir: "in" }).items.map((i) => i.id)];
      near.set(file, list);
    }
    return [...new Set([...list, ...(writing.get(name) ?? [])])].filter((p) => p !== file).sort();
  };

  for (let i = 0; i < queue.length; i++) {
    const [file, name] = queue[i];
    for (const rel of consumers(file, name)) {
      const f = load(rel);
      // Python imports only Python, JS/TS only JS/TS: the other family can never resolve to `file`
      if (!f || (f.fmt === "py") !== file.endsWith(".py")) continue;
      if (name !== "default" && !writes(f.body, name) && !/export\s*\*/.test(f.body)) continue;
      const links = await linksOf(f);
      for (const b of links.imports) {
        if ((b.imported !== name && b.imported !== "*") || !resolves(rel, f.fmt, b.source, file)) continue;
        if (b.imported === "*") {
          // the module object: `ns.renamed()`, or `const run = require()` of a default export
          if (name === "default") want(rel, b.local);
          else if (name !== symbol) want(rel, name, true);
          else continue;
          importers.add(rel);
          continue;
        }
        importers.add(rel);
        want(rel, b.local);
        if (f.fmt === "py") expose(rel, b.local);
        else for (const e of links.exports) if (!e.source && e.local === b.local) expose(rel, e.exported);
      }
      for (const e of links.exports) {
        if (!e.source || (e.local !== name && !(e.local === "*" && name !== "default"))) continue;
        if (!resolves(rel, f.fmt, e.source, file)) continue;
        importers.add(rel);
        expose(rel, e.local === "*" ? name : e.exported);
      }
    }
  }

  /** @type {Caller[]} */
  const out = [];
  for (const [rel, names] of [...confirm].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const f = load(rel);
    if (!f) continue;
    for (const [name, memberOnly] of names) {
      if (!f.body.includes(name)) continue;
      const status = { failed: false };
      const sites = await callSitesOf(f.fmt, f.body, name, status);
      if (status.failed) unparsed.add(rel);
      for (const site of sites) {
        // no own-def exclusion: a call under another name is not recursion (`def f(): return lib_f()`)
        if (memberOnly && !site.member) continue;
        importers.add(rel);
        out.push({ path: rel, line: site.line, symbol: site.enclosing, alias: name });
      }
    }
  }
  return out;
}

/**
 * Importers that only the persisted import graph can name: a file with an import edge to a def file
 * that mentions `symbol` anywhere (renamed, module object `m.symbol`), or that takes the module whole —
 * `import * as ns`, `const m = require()`, or a default import when `symbol` is the default export —
 * and so may never write the name. Over-count safe; adds to `importedBy` only, never to the risk.
 * @param {import("./store.js").Store} store
 * @param {string} root
 * @param {string} symbol
 * @param {{ path: string }[]} defs
 * @param {Map<string, unknown>} mentioning  files that mention `symbol`
 * @param {Set<string>} importers            filled
 */
async function graphImporters(store, root, symbol, defs, mentioning, importers) {
  const tsPaths = loadTsPaths(root);
  const name = escapeRegExp(symbol);
  const exportsAsDefault = new RegExp(
    `(export\\s+default|module\\.exports\\s*=)\\s+((async\\s+)?(function\\b\\s*\\*?|class\\b)\\s*)?${name}(?![\\w$])|(?<![\\w$])${name}\\s+as\\s+default\\b`,
  );
  const read = (/** @type {string} */ rel) => {
    try {
      return readFileSync(join(root, rel), "utf8");
    } catch {
      return "";
    }
  };
  for (const defPath of new Set(defs.map((d) => d.path))) {
    const isDefault = exportsAsDefault.test(read(defPath));
    for (const { id: rel } of store.related(defPath, { dir: "in" }).items) {
      if (importers.has(rel)) continue;
      if (mentioning.has(rel)) {
        importers.add(rel);
        continue;
      }
      const fmt = fmtOf(rel);
      if (!fmt || !isJsTs(fmt)) continue;
      const bindings = (await moduleLinksOf(fmt, read(rel))).imports;
      const whole = bindings.filter((b) => b.imported === "*" || (isDefault && b.imported === "default"));
      if (whole.some((b) => specResolvesTo(rel, b.source, defPath, tsPaths))) importers.add(rel);
    }
  }
}

// format tag for a repo-relative path, or null when no tree-sitter grammar applies.
function fmtOf(relPath) {
  const lang = langForExt(extname(relPath).toLowerCase());
  return lang ? lang.format : null;
}

/**
 * `rg -l -F` (`-w` with `word`) — repo-relative files containing the literal `text`, scoped to the indexed extensions.
 * A bounded discovery sweep (which files even mention a def's module name) before the precise
 * tree-sitter pass; over-listing is harmless (each candidate is confirmed downstream).
 * @param {string} text
 * @param {string} root
 * @param {string[]} include
 * @param {string[]} extra
 * @param {boolean} [word]  whole-word matches only
 * @returns {string[]}
 */
function rgListFiles(text, root, include, extra, word = false) {
  const out = rgSweep(word ? ["-l", "-F", "-w"] : ["-l", "-F"], text, root, include, extra, 64 * 1024 * 1024);
  return out.split("\n").filter(Boolean).map((p) => relative(root, p));
}

/**
 * Heuristic "could be reached from outside the repo" check, used only to hedge an isolated verdict
 * (no new schema): a non-underscore Python name (module-public) or a def whose source carries the
 * `export` keyword (JS/TS). Over-hedges safely (§7.2) — better a spurious caveat than a false silo.
 * @param {string} name
 * @param {{ format: string, body: string }[]} defs
 * @returns {boolean}
 */
function looksExternallyReachable(name, defs) {
  for (const d of defs) {
    if (d.format === "py" && !name.startsWith("_")) return true;
    if (isJsTs(d.format) && /(^|\n)\s*export\b/.test(d.body)) return true;
  }
  return false;
}
