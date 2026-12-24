// SQLite + FTS5 store. Slice 1: an FTS5 table (file granularity, BM25 ranking) plus a
// `file_index` table that tracks content-hash + mtime per file so re-indexing is incremental
// (§6). `kind`/`format` are first-class columns from day one (§3.1). Later slices add the
// nodes/edges/signals tables around this; recall keeps reading FTS.

import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { indexBody, splitIdent, hasToken } from "./tokenize.js";
import { cosine } from "./embedder.js"; // pure math — the ML dep stays lazy inside Embedder

// R-I3 peek: a fixed head+tail preview budget, in characters. Head+tail (not head-only) because for the
// payloads stash holds — logs, traces, tool results — the conclusion lives at the END (the failing frame,
// the exit code, the closing structure). The win is a BOUNDED RESULT: the caller gets ~head+tail bytes,
// never the whole blob, so the payload stays out of its context/token budget. NOTE it is *not* a DB-time
// win — SQLite materializes the column to run substr/length, so peek's local compute scales with payload
// (measured: ~comparable to getItem, slower past a few MB). A true O(1) peek would need the byte length
// stored at write time (deferred column). NOT the R-C7 anomaly-keep (full scan → stays in C7).
const STASH_HEAD = 160;
const STASH_TAIL = 80;

/**
 * SQL fence keeping only rows whose path lies under one of `prefixes` (whole segments: "rwx" matches
 * "rwx/a.js", never "rwxlite/a.js"). `substr(...) = p || '/'` with bound params — no LIKE, so `%`/`_` in a
 * name are literal. Applied in the candidate SELECT, before any LIMIT. No prefixes → empty fragment (SQL unchanged).
 * @param {string} col  a constant column name, never caller input
 * @param {string[]} prefixes  normalised: non-empty, no trailing "/"
 * @returns {{ sql: string, params: Record<string, string> }}
 */
function pathFence(col, prefixes) {
  if (!prefixes.length) return { sql: "", params: {} };
  /** @type {Record<string, string>} */
  const params = {};
  const terms = prefixes.map((p, i) => {
    params[`pp${i}`] = p + "/";
    return `substr(${col}, 1, length(:pp${i})) = :pp${i}`;
  });
  return { sql: `AND (${terms.join(" OR ")}) `, params };
}

/**
 * The one definition of a BM25-only `score`: raw -bm25 min-max scaled to [0,1] across the list (top
 * lexical hit = 1; a lone hit, or all-equal scores, = 1). Raw bm25 magnitudes are corpus-dependent and
 * can print as 0.00 for a top hit, so every kind (code/doc/fact/episode) is scaled here, once.
 * @template {{ score: number }} T
 * @param {T[]} rows
 * @returns {T[]}
 */
function scaleScores(rows) {
  if (!rows.length) return rows;
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of rows) {
    if (r.score < lo) lo = r.score;
    if (r.score > hi) hi = r.score;
  }
  return rows.map((r) => ({ ...r, score: hi > lo ? (r.score - lo) / (hi - lo) : 1 }));
}

/**
 * @typedef {Object} DocRow
 * @property {string} path    repo-relative file path
 * @property {string} kind    "code" | "doc"
 * @property {string} format  source/doc format tag: "ts" | "tsx" | "js" | "py" | "md" | ...
 * @property {string} body    file contents
 */

/**
 * @typedef {DocRow & { hash: string, mtime: number, size: number, nodes?: import("./chunker.js").Chunk[], imports?: string[], edges?: string[], git?: import("./gitsig.js").GitSig }} Upsert
 * `imports` are raw specifiers from the chunker; `edges` are those resolved to intra-repo dst paths
 * (edges.js); `git` is file-level activity metadata (gitsig.js). Vectors are not part of an upsert —
 * they are written afterwards by `putEmbeddings` / `putSectionEmbeddings`.
 */

/**
 * @typedef {Object} Changes
 * @property {Upsert[]} upserts   files to (re)index
 * @property {{ path: string, mtime: number }[]} touch  unchanged content, advanced mtime
 * @property {string[]} deletes   paths to drop from the index
 */

/**
 * @typedef {Object} ChunkRef
 * @property {string|null} symbol   function/class name, or the md heading; null for anonymous/file chunks
 * @property {string} nodeType      tree-sitter node type, "section" (md), or "file" (fallback chunk)
 * @property {number} startLine     0-based, inclusive
 * @property {number} endLine       0-based, inclusive
 */

/**
 * @typedef {Object} Hit
 * @property {string} path
 * @property {string} kind
 * @property {string} format
 * @property {number} score   the value the list is ordered by: BM25 (scaled per query) + import spreading; with embeddings on, that plus `embedWeight` × the query↔hit cosine (each scaled per query). Higher = more relevant. Comparable within one result list only, not across queries.
 * @property {boolean} keyword  true = the hit matched the keyword (FTS) index (it also covers id/path tokens and, for fact/episode, stemmed forms: "refunded" matches "refund"); false = added by meaning only (a KNN nominee that doesn't match, embeddings on, fact/episode). Use this, not `score > 0`, to tell a word match from a meaning-only hit.
 * @property {number} [cosine]  raw query↔hit semantic similarity in [-1,1] (fact/episode, embeddings
 *                            mode only; absent in BM25-only mode). The KNN cosine litectx already
 *                            computes for ranking, surfaced verbatim (raw; `score` carries its scaled form when embeddings are on).
 *                            An UNBLESSED signal: it separates related from unrelated in aggregate but
 *                            has no reliable per-query threshold (R-S8), so the caller owns any cut.
 * @property {import("./gitsig.js").GitSig | null} [git]  file-level git activity (grounding, not scored)
 * @property {ChunkRef | null} [chunk]  the best-matching chunk inside the hit (function pointer >
 *                            file pointer); null when nothing localizes — written memory has no
 *                            chunks (the row IS the unit), and a path-only match names none
 * @property {string | null} [body]  present ONLY when recall is called with `{ body: true }` (RT-3
 *                            inline-body): the hit's content inlined. VERBATIM stored text for written
 *                            memory; the localized chunk's indexed body for a file hit; the whole file
 *                            (read fresh from disk) when nothing localized; null when the file is gone
 *                            or the id is unknown. Off by default — recall returns pointers, not payloads.
 * @property {string|null} [provenance]  written memory only (slice 5c): "human" | "agent" — the
 *                            VALIDATION status (signed-off vs the agent's own assertion), NOT a quality
 *                            signal and NEVER scored: an agent fact may be perfectly true, awaiting HITL.
 *                            Surfaced for the caller to decide; absent on indexed files (not a claim).
 * @property {number} [use]   written memory only (slice 5c): recall-demand count ('recall' rows only —
 *                            fetches excluded, the fetch-toll). Surfaced, NEVER ranked — a fresh effective
 *                            memory has use 0, so ranking on it would be a popularity prior (§14 #4).
 * @property {number|null} [occurredAt]  written memory only (slice 5c): episode timestamp (epoch ms);
 *                            null for facts; absent on indexed files.
 * @property {Record<string, unknown>} [meta]  written memory only (RT-3 #3): the opaque caller
 *                            metadata supplied to `remember`, parsed back from its sealed JSON store
 *                            and returned VERBATIM. Absent when the memory carries none and on every
 *                            indexed file (a file has no caller metadata). Never tokenized/ranked.
 * @property {number} [rid]   INTERNAL (doc search only): the FTS row id (`docs` for code, `doc_fts` for doc), so ranking/vector routing can tell
 *                            apart the several section rows of one md path. Stripped before any public hit.
 */

/**
 * A graph node's STRUCTURE (what `getNode` returns) — distinct from its body (`get`). Kind-agnostic:
 * an indexed file carries its chunks + import-edge counts; written memory is a zero-chunk, zero-edge node.
 * @typedef {Object} GraphNode
 * @property {string} id                     repo-relative path (file) or written-memory id
 * @property {string} kind
 * @property {string} format
 * @property {"file"|"direct"} source
 * @property {string|null} [provenance]      written memory only: "human" | "agent"
 * @property {import("./gitsig.js").GitSig | null} git  file activity (grounding, not scored); null for written memory
 * @property {ChunkRef[]} chunks             the symbols inside a file node; [] for written memory
 * @property {{ imports: number, importedBy: number }} edges  persisted `import`-edge counts (EXACT; calls are impact()'s job)
 */

/**
 * One neighbour returned by `related` — a node reached by walking persisted edges from the seed.
 * @typedef {Object} RelatedNode
 * @property {string} id
 * @property {string|null} kind    null when the neighbour isn't an indexed node (e.g. an import to a file outside scope)
 * @property {string|null} format
 * @property {number} hops         BFS distance from the seed (nearest-hop-wins)
 * @property {"out"|"in"} via      "out" = the seed imports it; "in" = it imports the seed
 */

// partial index: finds sidecar rows still missing their rowid (a foreign/older writer's rewrite) in O(1)
const RID_INDEX = "CREATE INDEX IF NOT EXISTS doc_scope_norid ON doc_scope(path) WHERE rid IS NULL; CREATE INDEX IF NOT EXISTS doc_scope_rid ON doc_scope(rid, scope, expires_at)"; // 2nd: covers the rowid-keyed search fence

// partial index: finds file_index rows with no code-row pointer yet (legacy / a foreign writer's rewrite) in O(1)
const CODE_RID_INDEX = "CREATE INDEX IF NOT EXISTS file_index_nocoderid ON file_index(path) WHERE code_rowid IS NULL";

const SCHEMA = [
  // path tokens are folded into `body` (doubled) so filename matches count;
  // path/kind/format and the slice-7 write-path metadata are stored but not full-text indexed.
  //   source     — 'file' (indexed from disk) | 'direct' (written via remember). The recall gate
  //                rides `docs` for ALL kinds; written memory is never in `file_index`, so the
  //                incremental sweep (deletes = file_index keys) structurally can't touch it —
  //                `source` makes that invariant explicit and powers forget-by-query / HITL.
  //   provenance — 'human' | 'agent' (written memory only; NULL for indexed files). The trust axis.
  //   occurred_at— episode timestamp (epoch ms; NULL for facts/docs/code). Stored, not yet scored.
  "CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(path UNINDEXED, kind UNINDEXED, format UNINDEXED, source UNINDEXED, provenance UNINDEXED, occurred_at UNINDEXED, body)",
  // `doc_fts` = the SAME shape/tokenizer as `docs`, but holds ONLY kind='doc' rows (indexed md sections, written
  // docs, ingest segments, blob filename rows); `docs` then holds code rows only. FTS5 BM25 stats (IDF, avg
  // length) are table-wide, so docs sharing a table with code shifted code ranking (aurora-mixed HARD MRR 0.414
  // py-only vs 0.294 with md sections). Recall is already one query per kind, so a table per kind is free.
  // Unstemmed on purpose (default unicode61, like `docs`) — stemming breaks code/doc recall floors.
  "CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(path UNINDEXED, kind UNINDEXED, format UNINDEXED, source UNINDEXED, provenance UNINDEXED, occurred_at UNINDEXED, body)",
  // change detection (§6): (mtime, size) is the fast skip, content_hash the arbiter.
  // size guards the case where an edit lands within one filesystem mtime tick of the last
  // index (mtime unchanged but length moved); `index({ force: true })` covers the rest.
  "CREATE TABLE IF NOT EXISTS file_index(path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, mtime INTEGER NOT NULL, size INTEGER NOT NULL, indexed_at INTEGER NOT NULL, code_rowid INTEGER)", // code_rowid = this file's `docs` rowid (-1 = no code row: a doc file; NULL = unknown/legacy) — `docs.path` is UNINDEXED, so a by-path lookup/delete scans every code row
  // symbol-level chunks (slice 2): the structural substrate. Recall still gates on `docs`
  // (file-granularity) — these line-ranged nodes carry file-level git metadata (slice 4) and
  // anchor call edges (slice 5). `symbol` is nullable (anonymous arrows, preambles); rows are
  // owned by `path`.
  // `stamp` is the index-format hash ({@link indexStamp}) of the litectx that WROTE each chunk. A
  // writer that predates this column (an old global CLI) uses a named INSERT that omits it, so its
  // rows fall back to the DEFAULT 0 — self-identifying as stale (0 is the reserved "rebuild me"
  // sentinel). This catches a FOREIGN writer poisoning a subset of files, which the whole-index
  // `PRAGMA user_version` stamp structurally cannot (a foreign writer never touches user_version).
  "CREATE TABLE IF NOT EXISTS nodes(id INTEGER PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, format TEXT NOT NULL, symbol TEXT, node_type TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, body TEXT NOT NULL, stamp INTEGER NOT NULL DEFAULT 0)",
  "CREATE INDEX IF NOT EXISTS nodes_path ON nodes(path)",
  // directed graph edges (slice 4): `type` is always 'import' today (recall spreading); call
  // relationships are computed on demand by impact(), never stored. File-granularity src→dst;
  // owned by `src_path` (refreshed when the importer is re-indexed). Indexed both ways so
  // recall can read neighbours off the same rows.
  "CREATE TABLE IF NOT EXISTS edges(id INTEGER PRIMARY KEY, type TEXT NOT NULL, src_path TEXT NOT NULL, dst_path TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS edges_src ON edges(type, src_path)",
  "CREATE INDEX IF NOT EXISTS edges_dst ON edges(type, dst_path)",
  // file-level git activity (slice 4): commit count + last-commit time, attached to hits as
  // displayed grounding — NOT scored (§4.1). 1:1 with `path`, refreshed when a file is re-indexed.
  "CREATE TABLE IF NOT EXISTS git_sig(path TEXT PRIMARY KEY, commits INTEGER NOT NULL, last_commit INTEGER)",
  // file-level embeddings (slice 6, opt-in tier): one float32 vector per file, stored as a BLOB in
  // the SAME db (no sqlite-vec — recall is BM25-gated, so cosine only ever runs over the candidate
  // pool, never the corpus; brute-force is sub-ms regardless of repo size, POC-validated). Only
  // populated when the embeddings tier is on; 1:1 with `path`, refreshed/dropped with the file.
  "CREATE TABLE IF NOT EXISTS file_embeddings(path TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL)",
  // written-memory embeddings — the SAME shape as file_embeddings but a SEPARATE keyspace. `file_embeddings`
  // is keyed by repo file path; a written vector is keyed by memKey(owner,id) (fact/episode) or a direct-doc
  // id. In the global tier memKey is the BARE id, indistinguishable from a file path — so sharing one table
  // let a `remember()` whose id equals a source path clobber that file's vector (and a `forget` delete the
  // file's vector). Splitting the tables makes the collision structurally impossible: file recall reads only
  // file_embeddings, fact/episode recall only mem_embeddings (doc spans both — file .md + written docs).
  "CREATE TABLE IF NOT EXISTS mem_embeddings(path TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL)",
  // indexed-md sections (tinymem retrieval change): each heading section of a `.md` file is its OWN `docs` row
  // (FTS5 rowid = doc_rowid). This sidecar maps that row to its `nodes` chunk (line range/symbol come from
  // there — nothing duplicated) and carries the section's own embedding. A `docs` file row with no row here is
  // a legacy whole-file row (code, or md indexed before this table existed) and keeps its old behaviour.
  "CREATE TABLE IF NOT EXISTS doc_sections(doc_rowid INTEGER PRIMARY KEY, path TEXT NOT NULL, node_id INTEGER NOT NULL, dim INTEGER, vec BLOB)",
  "CREATE INDEX IF NOT EXISTS doc_sections_path ON doc_sections(path)",
  // recall audit log (slice 7): one row per recall hit — the genuine access log §4's base-level
  // tier will later score (written memory produces real access events, not git's proxy). v1 records
  // it but does not rank on it. Also feeds HITL promotion (§3.2): an agent fact whose hit count
  // crosses the review threshold becomes a human-review candidate. Append-only; many rows per path.
  // `symbol` = the hit's best-matching chunk (chunk-granular recall) so the future edit-bind can
  // join "recalled" and "edited" at the same grain (§14 #4); NULL for written memory / unlocalized.
  // `action` tags the row's signal type (slice 9): 'recall' = real demand (ranked retrieval);
  // 'fetch' = a get(id) body read — mechanically coupled to the recall that produced the id, so
  // counting it as a SUM would double-count demand (the fetch-toll, §14 #4). Demand readers (recallCount,
  // reviewCandidates) filter to 'recall'. The ONE exception is promotionCandidates (episodes): it counts
  // 'fetch' rows that have an earlier-or-equal 'recall' of the same path — an AND ("recalled, then used"),
  // never recall+fetch added. `recall({body:true})` logs a fetch row too (it hands the body back with no get).
  "CREATE TABLE IF NOT EXISTS recall_log(id INTEGER PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, symbol TEXT, action TEXT NOT NULL DEFAULT 'recall', ts INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS recall_log_path ON recall_log(path)",
  // raw text of direct-written memory (slice 9): the FTS body is the *searchable surface*
  // (indexBody folds path tokens + camel parts), and unlike an indexed file there is no file on
  // disk to re-read — so `get(id)` needs the original text stored verbatim. One row per written
  // id, upserted by `writeMemory`, dropped by `forgetMemory`. Indexed files never get a row.
  "CREATE TABLE IF NOT EXISTS mem_text(path TEXT PRIMARY KEY, text TEXT NOT NULL)",
  // opaque caller metadata for direct-written memory (RT-3 #3): a sealed JSON passthrough so a
  // consumer mounting litectx as a generic key-value memory store (bareagent's `Store`) can attach an
  // arbitrary dict ({sessionId, tag, author, …}) and get it back VERBATIM. DELIBERATELY a plain
  // sibling table, not an `mem`/`docs` column: it lives in NO fts5 table, so it is sealed by
  // construction — never tokenized, never searched, never scored (litectx stores the bytes, never
  // reads their meaning). One row per written id when meta is supplied; upserted/cleared by
  // `writeMemory`, dropped by `forgetMemory`. A new `CREATE TABLE IF NOT EXISTS` = the most additive
  // migration possible (old dbs gain an empty table, no backfill). Guidance: small structured tags,
  // not payloads — a big blob inflates every hit; park those in `stash`.
  "CREATE TABLE IF NOT EXISTS mem_meta(path TEXT PRIMARY KEY, meta TEXT NOT NULL)",
  // scope keys for written memory (§4.4 Isolate; gate #1 cleared 2026-06-13): two nullable dims —
  // `owner` (NULL = global / not-actor-bound) and `session` (NULL = durable / not-run-bound) — that
  // filter recall so a run's volatile context isn't buried by other sessions, and a shared store
  // isolates per actor. Kind-aware at write (`writeMemory`): `fact` = owner-scoped (durable,
  // cross-session); `episode` = owner + session (volatile, own-run). A SIBLING table, not columns on
  // `mem`: the `mem` FTS5 table takes no `ALTER ADD COLUMN`, so this mirrors `mem_meta` — a
  // `CREATE TABLE IF NOT EXISTS` (old DBs gain an empty table, no backfill; a missing row LEFT-JOINs to
  // NULL/NULL = global/durable = visible, so the filter is byte-identical to today when unset). The
  // read filter (`search`/`knnCandidates`) is `(:me IS NULL OR owner IS NULL OR owner=:me) AND
  // (:sid IS NULL OR session IS NULL OR session=:sid)` — an unset reader (`owner`/`session` = NULL on
  // the Store) sees everything (single-tenant default). One row per scoped written id; refreshed on
  // re-write, dropped by `forgetMemory`. `code`/`doc` are the per-worktree FS index, never scoped here.
  "CREATE TABLE IF NOT EXISTS mem_scope(path TEXT PRIMARY KEY, owner TEXT, session TEXT, created_at INTEGER)",
  // per-upload lifecycle for DIRECT doc/blob rows (multis M3 R2 + R5; `created_at` for recentMemory).
  // Distinct from `mem_scope`:
  //   - `mem_scope` is instance IDENTITY (owner/session, derived from the Store) on fact/episode rows.
  //   - `doc_scope` is per-upload CONTENT TAGS (scope/expires_at/created_at, set at write) on direct
  //     docs/blobs. A SIBLING table (the `docs` FTS5 table takes no ALTER ADD COLUMN), mirroring
  //     `mem_scope`/`mem_meta`. `scope`/`expires_at` both NULL = global / never-expire: `scope` fences
  //     one customer's uploads from another's (recall filter = `scope ∪ NULL`, so the global kb stays
  //     visible from any chat); `expires_at` (epoch ms) excludes expired rows from recall/get and is
  //     reclaimed by `purge()`. `created_at` (epoch ms, set on every direct-doc write) orders
  //     `recentMemory` (recall's empty-match recency sibling) newest-first.
  // Since `created_at` must exist for EVERY direct doc, the write path now records a row unconditionally
  // (not only when scoped/expiring) — but a `scope=NULL, expires_at=NULL` row is byte-identical under the
  // recall/get LEFT JOIN to the old "no row" (still global/forever), so the fence is unchanged. A missing
  // row (file-indexed rows, or direct docs written before this column existed) LEFT-JOINs to NULL on all
  // three: global, forever, and undated — so legacy undated docs still appear in recentMemory, sorted last.
  "CREATE TABLE IF NOT EXISTS doc_scope(path TEXT PRIMARY KEY, scope TEXT, expires_at INTEGER, created_at INTEGER, rid INTEGER)", // rid = the direct doc's doc_fts rowid (doc_fts.path is UNINDEXED — a by-path lookup scans every body)
  "CREATE INDEX IF NOT EXISTS doc_scope_expires ON doc_scope(expires_at)",
  // bare get(id) finds a tenant's direct doc by its PUBLIC id (the text after the \x1E key separator): an expression index makes that lookup a seek, not a scan
  "CREATE INDEX IF NOT EXISTS doc_scope_pub ON doc_scope(substr(path, instr(path, char(30)) + 1))",
  // written-memory FTS (slice 7b, §5.1): facts/episodes live in their OWN porter-stemmed table, so
  // "refund policy" finds a fact saying "refunds…" (short prose has no redundancy to absorb FTS5's
  // lack of stemming — measured morph MRR 0.000 → 0.722 with porter, exact unchanged). code/doc stay
  // on the unstemmed `docs` table — porter-everywhere was measured and REJECTED (in code, word-forms
  // are distinct symbols; aurora gate broke, gitdone P@1 collapsed). Kinds never share a ranking, so
  // a kind routes to exactly one table and BM25 scores never merge across the two. Direct-written
  // `doc` rows live in `doc_fts` (one kind = one ranking domain).
  "CREATE VIRTUAL TABLE IF NOT EXISTS mem USING fts5(path UNINDEXED, kind UNINDEXED, format UNINDEXED, provenance UNINDEXED, occurred_at UNINDEXED, body, tokenize='porter unicode61')",
  // chunk-level edit history (slice 5a, §14 #4 view #3): one row each time index() OBSERVES a chunk's
  // body change — added or modified vs the previously-stored `nodes.body`. This is litectx's own
  // witnessed edit stream (the edit-bind POC validated next-use prediction off it, AUC 0.75–0.98).
  // It powers recentActivity() — "what was I working on" — and NOTHING else: the edit→recall re-rank
  // ships at zero (falsified repo-dependent, §14 #4 view #1), so this never touches search ranking.
  // A cold build records nothing (a first/`force` index is not editing). Append-only, many rows per
  // chunk; read recency-windowed. `symbol` nullable (same chunk identity as `nodes`).
  "CREATE TABLE IF NOT EXISTS chunk_edits(id INTEGER PRIMARY KEY, path TEXT NOT NULL, symbol TEXT, kind TEXT NOT NULL, ts INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS chunk_edits_ts ON chunk_edits(ts)",
  // keyed agent-context store (R-C4 restorable compression): parked payloads the agent drops from its
  // window and rehydrates by exact id. DELIBERATELY a plain table, not fts5 — a stash is never searched
  // (so it can't pollute recall, on ANY kind) and never pruned (so restore always works); it is reached
  // only by id via getItem and lives until an explicit forget. First citizen of the "agent context"
  // domain (keyed working-set), kept separate from the searchable memory core (mem/docs). Future R-W3
  // (session state) / R-W4 (notes) get their OWN tables; R-I3 summary / R-I1 scope are a cheap nullable
  // ALTER on this plain table if/when built — not reserved here (we don't speculate; AGENT_RULES).
  "CREATE TABLE IF NOT EXISTS stash(path TEXT PRIMARY KEY, text TEXT NOT NULL, created_at INTEGER NOT NULL)",
  // byte-exact store for non-chunkable uploads (multis M3 R3): xlsx/xml/code/binary that the consumer
  // wants kept and retrievable but NOT body-searched. The bytes live here as a BLOB (POC-proven byte-exact
  // round-trip; a TEXT column mangles non-UTF8 — the column type is load-bearing). Each blob ALSO gets a
  // direct `docs` row whose FTS `body` is ONLY the filename, so recall finds it by name without parsing the
  // bytes; `get(id)` returns the original bytes from here. 1:1 with the `docs` row by `path`; dropped by
  // `forgetMemory`/`purge` alongside it. Distinct from `stash` (parked agent payloads, reached only by id,
  // never recallable): a blob IS recallable by filename and carries scope/expiry like any uploaded doc.
  "CREATE TABLE IF NOT EXISTS blobs(path TEXT PRIMARY KEY, bytes BLOB NOT NULL, filename TEXT NOT NULL)",
];

/** Memory kinds stored in the stemmed `mem` table; everything else rides `docs`. */
export const MEM_KINDS = new Set(["fact", "episode"]);

// Owner-qualified storage key (multis M4 W4). A `fact`/`episode` row's PHYSICAL key folds its owner
// into the id — `owner\x1Fid` — so two tenants' same id (`fact:age`) are DISTINCT rows under the one
// `path PRIMARY KEY`, with NO table-shape change (the alternative — a real composite PK — would have
// to add an `owner` column to mem_text/mem_meta/file_embeddings and re-key the FTS `mem` table; this
// keeps all five tables as-is). The owner stays a `mem_scope` column too (redundant with the prefix)
// because every LIST/search fence keys on that column, not the path — so those queries are untouched.
// An ownerless (global / single-tenant) row keeps `path = id` verbatim → byte-identical legacy, no
// migration. The consumer never sees the prefix: reads strip it back to the public id ({@link memId}).
const MEM_KEY_SEP = "\x1f"; // ASCII Unit Separator — illegal in a path/id/owner (guarded on write)
/**
 * Physical mem-table key for an `(owner, id)` pair. `owner == null` → the bare `id` (global tier,
 * legacy-identical). The separator can't collide with real ids (control char), so {@link memId}
 * reverses it unambiguously.
 * @param {string|null|undefined} owner @param {string} id @returns {string}
 */
function memKey(owner, id) {
  return owner == null ? id : owner + MEM_KEY_SEP + id;
}
// Direct-DOC storage key — its OWN namespace, distinct from the fact/episode keys above. A direct doc
// (remember kind 'doc', an ingest segment, a blob) and a fact/episode share the sidecar tables (mem_text,
// mem_meta, mem_embeddings, recall_log), all keyed by one `path`; if both used {@link memKey} a doc `x` and a
// fact `x` of the same tenant (or both global) would be ONE sidecar row — a doc recall would return the
// fact's body and forgetting the fact would delete the doc. So a doc key is `scope\x1Eid` (scoped) or
// `\x1Eid` (global/unscoped): ASCII Record Separator, a different control char from the fact separator, so
// the two key spaces can never meet. File-indexed doc rows (source='file') keep their file path.
const DOC_KEY_SEP = "\x1e";
/**
 * Physical key of a DIRECT doc/blob row. Always carries {@link DOC_KEY_SEP} (the global tier too), so a doc
 * key is structurally distinct from a fact key and from a file path.
 * @param {string|null|undefined} scope @param {string} id @returns {string}
 */
function docKey(scope, id) {
  return (scope ?? "") + DOC_KEY_SEP + id;
}
/**
 * Strip the owner/scope prefix off a stored key → the public id the caller wrote: everything after the first
 * `\x1F` (a fact/episode `owner\x1Fid`) or `\x1E` (a direct doc `scope\x1Eid`, global `\x1Eid`). A no-op for an
 * ownerless fact, a file path, or code (none carry a separator). Applied at every consumer-facing return so an id
 * round-trips back through write/get. New writes reject both separators in an id.
 * @param {string} key @returns {string}
 */
export function memId(key) {
  const i = key.search(/[\x1e\x1f]/);
  return i < 0 ? key : key.slice(i + 1);
}
/**
 * Reject the reserved separators in a caller-supplied id/owner/scope (W4 injection guard): without this a
 * tenant could embed `\x1F`/`\x1E` in an id to forge another tenant's physical key. Thrown on write only.
 * @param {string|null|undefined} v @param {string} what @returns {void}
 */
function assertNoMemSep(v, what) {
  if (v != null && (v.includes(MEM_KEY_SEP) || v.includes(DOC_KEY_SEP))) throw new Error(`litectx: ${what} may not contain the reserved \\x1F / \\x1E separators`);
}

/**
 * Reconstruct a stored embedding BLOB into a copied, 4-byte-aligned Float32Array — the copy means it
 * never aliases SQLite's internal buffer.
 * @param {Buffer} buf
 * @returns {Float32Array}
 */
function blobToVec(buf) {
  const u8 = Uint8Array.from(buf);
  return new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4);
}

/**
 * Would this call put data in the file? Decides when a lazy store must create it. Reads keep serving the empty
 * stand-in, and so do UPDATE/DELETE (nothing to change in an empty store).
 * `transaction` counts as a write (it exists to group them).
 * @param {string | symbol} method @param {unknown} arg
 * @returns {boolean}
 */
function isWrite(method, arg) {
  if (method === "transaction") return true;
  const sql = String(arg ?? "").trimStart();
  if (method === "pragma") return /^user_version\s*=/i.test(sql);
  return /^(INSERT|REPLACE|CREATE|DROP|ALTER|VACUUM|REINDEX)\b/i.test(sql);
}

export class Store {
  /**
   * @param {string} dbPath path to the SQLite file, or ":memory:"
   * @param {{ owner?: string|null, session?: string|null }} [scope]  this instance's identity (§4.4):
   *   `owner` = the actor (NULL = unscoped → sees all owners); `session` = the run (NULL = durable →
   *   sees all sessions). Drives both the write-time scope of new memory and the recall read filter.
   */
  constructor(dbPath, scope = {}) {
    /** @type {string|null} */
    this.owner = scope.owner ?? null;
    /** @type {string|null} */
    this.session = scope.session ?? null;
    // Lazy file: a file-backed store whose file does not exist yet is served by an empty in-memory stand-in (reads
    // behave as an empty store) and the real file + folder are created on the FIRST WRITE (see `_materialize`).
    // `:memory:` and an existing file open exactly as before.
    /** @type {boolean} */
    this._initing = false;
    /** @type {string | null} */
    this._lazyPath = dbPath !== ":memory:" && !existsSync(dbPath) ? dbPath : null;
    /** @type {any} */
    this._cur = new Database(this._lazyPath ? ":memory:" : dbPath);
    /** @type {any} */
    /** @type {Record<string | symbol, unknown>} */
    const overrides = {}; // a caller replacing a method (a test spying on prepare) wraps ours, never ours itself
    this.db = new Proxy(this._cur, {
      set: (_t, prop, v) => ((overrides[prop] = v), true),
      get: (_t, prop) => {
        if (prop in overrides) return overrides[prop];
        if (prop === "prepare") {
          // A statement prepared on the stand-in is re-prepared on the real file when it is used after the move,
          // so a method that prepares a DELETE, then writes, then runs the DELETE still hits the real db.
          return (/** @type {string} */ sql) => {
            if (!this._lazyPath) return this._cur.prepare(sql);
            if (!this._initing && (isWrite("prepare", sql) || existsSync(this._lazyPath))) this._materialize();
            let db = this._cur;
            let st = db.prepare(sql);
            const cur = () => (db === this._cur ? st : ((db = this._cur), (st = db.prepare(sql))));
            return {
              run: (/** @type {any[]} */ ...a) => cur().run(...a),
              get: (/** @type {any[]} */ ...a) => cur().get(...a),
              all: (/** @type {any[]} */ ...a) => cur().all(...a),
            };
          };
        }
        if (prop === "exec" || prop === "transaction" || prop === "pragma") {
          return (/** @type {any[]} */ ...a) => {
            if (this._lazyPath && !this._initing && (isWrite(prop, a[0]) || existsSync(this._lazyPath))) this._materialize(); // a write creates the file; a file that appeared since (another process) is picked up
            return this._cur[prop](...a);
          };
        }
        const v = this._cur[prop];
        return typeof v === "function" ? v.bind(this._cur) : v;
      },
    });
    this._initing = true; // schema setup on the stand-in must not create the file
    this._init();
    this._initing = false;
  }

  /** @returns {boolean} true while the db file has not been created yet (the store is an empty stand-in) */
  get pending() {
    if (this._lazyPath !== null && !this._initing && existsSync(this._lazyPath)) this._materialize(); // someone else created it
    return this._lazyPath !== null;
  }

  /** Create the real file (and its folder) now and move onto it. Called by the first write; the stand-in holds nothing. */
  _materialize() {
    const path = /** @type {string} */ (this._lazyPath);
    const standIn = this._cur;
    // Lazy mode ends only once the real file is open AND initialised: if mkdirSync/open/init throws (read-only
    // folder), the stand-in stays and every later write retries and throws again, never "succeeds" into memory.
    let real;
    try {
      mkdirSync(dirname(path), { recursive: true });
      real = new Database(path);
      this._cur = real;
      this._lazyPath = null; // _init (reset, pending) must see the real file
      this._init();
    } catch (e) {
      this._cur = standIn;
      this._lazyPath = path;
      if (real) real.close();
      throw e;
    }
    standIn.close();
  }

  /** Pragmas, schema and self-heal on the current connection. */
  _init() {
    // Write/throughput pragmas (aurora-borrowed; ledger §12). The index is rebuildable, so
    // synchronous=NORMAL (durable under WAL, loses at most the last txn on power loss) is the
    // right trade. No-ops on :memory:, harmless there.
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("cache_size = -8000"); // ~8 MB page cache (negative = KiB)
    this.db.pragma("mmap_size = 268435456"); // 256 MB memory-mapped reads
    this.db.pragma("temp_store = MEMORY");
    for (const stmt of SCHEMA) this.db.exec(stmt);
    // self-heal pre-release schemas (CREATE IF NOT EXISTS leaves stale tables in place, and the
    // first INSERT would crash). The rule: an upgrade that can preserve data does; one that can't
    // only ever drops re-indexable data. A `docs` table without `source` predates the write path
    // (≤ 0.1.0) — it cannot contain written memory, only files `index()` rebuilds → reset. A
    // `recall_log` without `symbol` (pre-slice-8) or `action` (pre-slice-9) is column-additive →
    // ALTER, log preserved (pre-existing rows are all real recalls, so 'recall' is the true default).
    const docsCols = /** @type {{ name: string }[]} */ (this.db.pragma("table_info(docs)"));
    if (!docsCols.some((c) => c.name === "source")) this.reset();
    else {
      const logCols = /** @type {{ name: string }[]} */ (this.db.pragma("table_info(recall_log)"));
      if (!logCols.some((c) => c.name === "symbol")) this.db.exec("ALTER TABLE recall_log ADD COLUMN symbol TEXT");
      if (!logCols.some((c) => c.name === "action")) this.db.exec("ALTER TABLE recall_log ADD COLUMN action TEXT NOT NULL DEFAULT 'recall'");
      // recentMemory (multis M3 fast-follow): doc_scope gains `created_at` — column-additive, so an
      // ALTER preserves existing scope/expiry rows (their created_at backfills NULL = undated, sorts last).
      const dsCols = /** @type {{ name: string }[]} */ (this.db.pragma("table_info(doc_scope)"));
      if (!dsCols.some((c) => c.name === "created_at")) this.db.exec("ALTER TABLE doc_scope ADD COLUMN created_at INTEGER");
      const ridAdded = !dsCols.some((c) => c.name === "rid");
      if (ridAdded) this.db.exec("ALTER TABLE doc_scope ADD COLUMN rid INTEGER");
      this.db.exec(RID_INDEX);
      if (!(/** @type {{ name: string }[]} */ (this.db.pragma("table_info(file_index)"))).some((c) => c.name === "code_rowid")) this.db.exec("ALTER TABLE file_index ADD COLUMN code_rowid INTEGER");
      this.db.exec(CODE_RID_INDEX);
      // recentMemory on the memory axis (multis M4 R3): mem_scope gains `created_at` — the fact/episode
      // counterpart of doc_scope.created_at. Column-additive ALTER; pre-existing scope rows backfill NULL
      // (undated, sort last under DESC), exactly like the doc axis. Facts order by it; episodes by occurred_at.
      const msCols = /** @type {{ name: string }[]} */ (this.db.pragma("table_info(mem_scope)"));
      if (!msCols.some((c) => c.name === "created_at")) this.db.exec("ALTER TABLE mem_scope ADD COLUMN created_at INTEGER");
      // per-node index-format stamp (version-skew self-heal): column-additive ALTER. Pre-existing rows
      // (written by any litectx before this column) backfill DEFAULT 0 — the "rebuild me" sentinel — so
      // the first index() pass after upgrade re-chunks every file once, then they carry a live stamp.
      const nodeCols = /** @type {{ name: string }[]} */ (this.db.pragma("table_info(nodes)"));
      if (!nodeCols.some((c) => c.name === "stamp")) this.db.exec("ALTER TABLE nodes ADD COLUMN stamp INTEGER NOT NULL DEFAULT 0");
      this.migrateDocFts(); // split kind='doc' rows out of `docs` (before migrateMemEmbeddings, which reads direct docs from doc_fts)
      this.migrateMemEmbeddings(); // move written vectors out of the shared file_embeddings table (before re-keying)
      this.migrateOwnerKeyedMem();
      this.migrateDocKeyNamespace(); // direct docs → their own `scope\x1Eid` key space (after the vectors reached mem_embeddings and facts are keyed)
      this.healDocScopeRid(ridAdded); // every direct doc needs a sidecar row carrying its doc_fts rowid (after the migrations above moved/re-keyed rows)
      this.healCodeRowid(); // every indexed file needs its `docs` rowid pointer (a pre-pointer db, or a foreign writer's rewrite)
    }
  }

  /**
   * One-time migration: `docs` used to hold kind='doc' rows too; they now live in `doc_fts` (see SCHEMA). On an
   * old-layout db, ONE transaction moves every written/direct doc row (remember docs, ingest segments, blob
   * filename rows) into `doc_fts` with all columns — they have no file behind them and cannot be rebuilt — then
   * deletes all kind='doc' rows from `docs`. `doc_scope`/`mem_embeddings`/`blobs`/`mem_meta`/`mem_text` are keyed
   * by path, so they stay valid untouched. File-sourced doc rows (indexed md) are DROPPED, not moved: they are
   * re-derivable, and their `doc_sections.doc_rowid` would dangle against the new table's rowids. The
   * `doc_sections` rows go with them, and the stored index stamp is zeroed (the reserved "rebuild me" sentinel)
   * so the next `index()` is guaranteed to re-chunk the md files instead of trusting a now-md-less index.
   * Idempotent: a second open finds no kind='doc' row left in `docs` and does nothing. No-op on a fresh db.
   * @returns {void}
   */
  migrateDocFts() {
    if (!this.db.prepare("SELECT 1 FROM docs WHERE kind = 'doc' LIMIT 1").get()) return;
    const tx = this.db.transaction(() => {
      this.db.exec(
        "INSERT INTO doc_fts(path, kind, format, source, provenance, occurred_at, body) " +
          "SELECT path, kind, format, source, provenance, occurred_at, body FROM docs WHERE kind = 'doc' AND source = 'direct'"
      );
      // invalidate (never delete) the dropped md files' file_index entries: they are about to have no rows, and a
      // consumer that only runs a partial `index({paths})` must still re-chunk them (the same hash:"" / mtime:-1 /
      // size:-1 convention as the stamp-mismatch rebuild); a full pass then reports them as `updated`.
      this.db.exec("UPDATE file_index SET content_hash = '', mtime = -1, size = -1 WHERE path IN (SELECT path FROM docs WHERE kind = 'doc' AND source = 'file')");
      this.db.exec("DELETE FROM docs WHERE kind = 'doc'");
      this.db.exec("UPDATE doc_scope SET rid = NULL"); // the direct rows just got NEW doc_fts rowids — every sidecar rid is stale; the heal at the end of open refills them
      this.db.exec("DELETE FROM doc_sections");
      this.setStoredStamp(0);
    });
    tx();
  }

  /**
   * One-time migration: written-memory vectors used to share `file_embeddings`, keyed by memKey / direct-doc
   * id — which in the global tier collides with a same-named file path. Move any such legacy row into the
   * dedicated `mem_embeddings` table. A row is written-memory iff its key names a `mem` row or a direct
   * `docs` row (file rows live in `file_index`, never `mem`/direct-`docs`). Runs BEFORE migrateOwnerKeyedMem
   * so the re-key then finds the vectors in their new home. Idempotent (a re-run finds nothing to move) and a
   * no-op on a fresh db. An already-collided legacy row (id == file path) resolves toward the mem side; the
   * now-vectorless file re-embeds on the next embeddings-on index() (the backfill, no longer maskable).
   * @returns {void}
   */
  migrateMemEmbeddings() {
    const rows = /** @type {{ path: string, dim: number, vec: Buffer }[]} */ (
      this.db
        .prepare(
          "SELECT path, dim, vec FROM file_embeddings WHERE path IN (SELECT path FROM mem) " +
            "OR path IN (SELECT path FROM doc_fts WHERE source = 'direct')"
        )
        .all()
    );
    if (!rows.length) return;
    const ins = this.db.prepare(
      "INSERT INTO mem_embeddings(path, dim, vec) VALUES (@path, @dim, @vec) ON CONFLICT(path) DO UPDATE SET dim = excluded.dim, vec = excluded.vec"
    );
    const del = this.db.prepare("DELETE FROM file_embeddings WHERE path = ?");
    const tx = this.db.transaction(() => {
      for (const r of rows) (ins.run(r), del.run(r.path));
    });
    tx();
  }

  /**
   * One-time migration into the DOC key namespace ({@link docKey}). A direct doc (remember doc / ingest segment /
   * blob) used to share the fact/episode key space — bare `id` in the global tier (main), `scope\x1Fid` in the
   * 0.34.0 pre-release — so a doc and a same-id fact collided on the shared sidecars (`mem_text`/`mem_meta`/
   * `mem_embeddings`/`recall_log`). Every direct `doc_fts` row whose key lacks `\x1E` is converted: a legacy bare
   * global `x` → `\x1Ex`, a legacy bare scoped `x` (`doc_scope.scope='acme'`, main) → `acme\x1Ex`, a pre-release
   * `acme\x1Fx` → `acme\x1Ex`. Sidecars follow the row (`doc_fts`/`doc_scope`/`blobs` always MOVE — doc-only
   * tables; `mem_text`/`mem_meta`/`mem_embeddings` are SHARED with the memory axis, so they are COPIED while a
   * fact/episode still owns the old key and MOVED otherwise; `recall_log` doc rows move). It never throws on a
   * collision: when the target doc key already exists (a mixed-version db — a main-version writer wrote the old
   * shape after a prior migration, so it is the NEWER write) the converted row REPLACES the target. Pre-release
   * `\x1F` rows convert first, so a bare row for the same doc wins. One transaction; idempotent (a converted db
   * has no direct doc key lacking `\x1E`). Indexed md rows (`source='file'`) are never touched. Runs AFTER
   * {@link migrateOwnerKeyedMem} so the "does a fact still own this key" test sees final fact keys.
   * @returns {void}
   */
  migrateDocKeyNamespace() {
    const legacy = /** @type {{ path: string, scope: string|null }[]} */ (
      this.db
        .prepare("SELECT f.path AS path, ds.scope AS scope FROM doc_fts f LEFT JOIN doc_scope ds ON ds.path = f.path WHERE f.source = 'direct'")
        .all()
    )
      .filter((r) => !r.path.includes(DOC_KEY_SEP))
      // pre-release `scope\x1Fid` rows convert first, so a bare row for the same doc wins
      .sort((x, y) => Number(y.path.includes(MEM_KEY_SEP)) - Number(x.path.includes(MEM_KEY_SEP)) || (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
    if (!legacy.length) return;
    const factOwns = this.db.prepare("SELECT body FROM mem WHERE path = ?");
    const tx = this.db.transaction(() => {
      for (const { path: oldKey, scope: dsScope } of legacy) {
        const sep = oldKey.indexOf(MEM_KEY_SEP);
        const scope = sep >= 0 ? oldKey.slice(0, sep) : dsScope;
        const id = sep >= 0 ? oldKey.slice(sep + 1) : oldKey;
        const newKey = docKey(scope, id);
        // replace any existing target doc (the mixed-version case): drop its row + every sidecar first. Its
        // recall_log rows are append-only history of the same logical doc and stay.
        this.db.prepare("DELETE FROM doc_fts WHERE path = ? AND source = 'direct'").run(newKey);
        for (const t of ["doc_scope", "blobs", "mem_text", "mem_meta", "mem_embeddings"]) this.db.prepare(`DELETE FROM ${t} WHERE path = ?`).run(newKey);
        this.db.prepare("UPDATE doc_fts SET path = ? WHERE path = ? AND source = 'direct'").run(newKey, oldKey);
        for (const t of ["doc_scope", "blobs"]) this.db.prepare(`UPDATE ${t} SET path = ? WHERE path = ?`).run(newKey, oldKey);
        const fact = /** @type {{ body: string } | undefined} */ (factOwns.get(oldKey)); // a fact/episode keeps the old key → its sidecar stays
        for (const [t, cols] of /** @type {[string, string][]} */ ([["mem_text", "text"], ["mem_meta", "meta"], ["mem_embeddings", "dim, vec"]])) {
          if (fact) this.db.prepare(`INSERT INTO ${t}(path, ${cols}) SELECT ?, ${cols} FROM ${t} WHERE path = ?`).run(newKey, oldKey);
          else this.db.prepare(`UPDATE ${t} SET path = ? WHERE path = ?`).run(newKey, oldKey);
        }
        this.db.prepare("UPDATE recall_log SET path = ? WHERE path = ? AND kind = 'doc'").run(newKey, oldKey);
      }
    });
    tx();
  }

  /**
   * One-time W4 migration (multis M4): re-key existing owner-tagged `fact`/`episode` rows from the bare
   * `id` to the owner-qualified `owner\x1Fid` so they share the new write scheme (else a post-upgrade
   * `remember` of the same id would create a SECOND, duplicate row at the encoded key instead of
   * superseding the legacy one). Ownerless/global rows (`owner IS NULL`) are left untouched — their key
   * is `id` under both schemes (byte-identical legacy, no migration). Pre-W4 a collision was impossible,
   * so each id had at most ONE owner → re-keying every path-keyed sidecar (incl. the `recall_log` demand
   * history) by exact match is unambiguous. Idempotent: a path already carrying the separator (a fresh
   * W4 write, or a prior run) is skipped. A no-op scan on a single-tenant / fresh db (no owner rows).
   * FTS5 tolerates `UPDATE` of its UNINDEXED `path` column (MATCH survives) — verified before shipping.
   * @returns {void}
   */
  migrateOwnerKeyedMem() {
    const legacy = /** @type {{ path: string, owner: string }[]} */ (
      this.db.prepare("SELECT path, owner FROM mem_scope WHERE owner IS NOT NULL AND instr(path, char(31)) = 0").all()
    );
    if (!legacy.length) return;
    // mem/mem_text/mem_meta/mem_scope/mem_embeddings hold ONLY written-memory rows, so a path match is
    // unambiguous. recall_log is SHARED with code/doc rows: a fact id that coincidentally equals a file
    // path / doc id must not drag the wrong row along, so its re-key is scoped to the mem kinds. (mem
    // vectors now live in their OWN mem_embeddings table — the former file_embeddings sharing is gone.)
    const memTables = ["mem", "mem_text", "mem_meta", "mem_embeddings", "mem_scope"]; // mem_scope last (we iterate it)
    const tx = this.db.transaction(() => {
      for (const { path, owner } of legacy) {
        const newKey = memKey(owner, path);
        for (const t of memTables) this.db.prepare(`UPDATE ${t} SET path = ? WHERE path = ?`).run(newKey, path);
        this.db.prepare("UPDATE recall_log SET path = ? WHERE path = ? AND kind IN ('fact', 'episode')").run(newKey, path);
      }
    });
    tx();
  }

  /**
   * Clear all FILE-sourced data, preserving written memory and the audit log (slice 9 validation
   * fix; used by `index({ force: true })`). A force pass re-reads every file from disk — so file
   * rows, chunks, edges, git metadata, and file embeddings are all re-derivable and dropped. What
   * is NOT re-derivable is never touched: written memory (`mem`, `mem_text`, direct `docs` rows,
   * their embeddings — no file behind them) and `recall_log` (append-only demand history). This is
   * the "survives every index() pass" contract (§3.2) extended to its last gap: `force: true` used
   * to call `reset()` and silently destroy every fact. Written embeddings survive because the
   * subquery scopes the delete to `file_index` keys — written rows are never in `file_index`.
   */
  clearIndexed() {
    const tx = this.db.transaction(() => this._clearIndexedRows());
    tx();
  }

  /**
   * Make every direct doc's sidecar row carry its `doc_fts` rowid. `full` (the one-time column-add): also create
   * the sidecar row for a legacy direct doc that never had one (NULL scope/expiry ≡ absent under every LEFT JOIN).
   * Otherwise only fills NULL rids (a foreign/older writer's rewrite; -1 = a sidecar with no row behind it, so the probe never re-fires). Returns whether it did anything.
   * @param {boolean} [full] @returns {boolean}
   */
  healDocScopeRid(full = false) {
    if (!full && !this.db.prepare("SELECT 1 FROM doc_scope WHERE rid IS NULL LIMIT 1").get()) return false;
    const tx = this.db.transaction(() => {
      this.db.exec("CREATE TEMP TABLE IF NOT EXISTS _rid(path TEXT PRIMARY KEY, r INTEGER) WITHOUT ROWID; DELETE FROM _rid");
      this.db.exec("INSERT OR REPLACE INTO _rid SELECT path, rowid FROM doc_fts WHERE source = 'direct'");
      this.db.exec("UPDATE doc_scope SET rid = COALESCE((SELECT r FROM _rid WHERE _rid.path = doc_scope.path), -1) WHERE rid IS NULL");
      if (full) this.db.exec("INSERT INTO doc_scope(path, scope, expires_at, created_at, rid) SELECT path, NULL, NULL, NULL, r FROM _rid WHERE path NOT IN (SELECT path FROM doc_scope)");
      this.db.exec("DROP TABLE _rid");
    });
    tx();
    return true;
  }

  /**
   * Fill `file_index.code_rowid` for rows that lack it, in one `docs` pass (a no-op, O(1) via the partial
   * index, once every row has a pointer). A file with no `docs` row (a doc file) gets -1.
   * @returns {boolean} whether any row needed filling
   */
  healCodeRowid() {
    if (!this.db.prepare("SELECT 1 FROM file_index WHERE code_rowid IS NULL LIMIT 1").get()) return false;
    this.db.transaction(() => {
      this.db.exec("CREATE TEMP TABLE IF NOT EXISTS _crid(path TEXT PRIMARY KEY, r INTEGER) WITHOUT ROWID; DELETE FROM _crid");
      this.db.exec("INSERT OR REPLACE INTO _crid SELECT path, rowid FROM docs WHERE source = 'file'");
      this.db.exec("UPDATE file_index SET code_rowid = COALESCE((SELECT r FROM _crid WHERE _crid.path = file_index.path), -1) WHERE code_rowid IS NULL");
      this.db.exec("DROP TABLE _crid");
    })();
    return true;
  }

  /**
   * The `docs` (code) rowid of an indexed file via its `file_index` pointer, never a `docs` path scan. A path that
   * is not indexed, or is a doc file (-1), has no code row. A row whose pointer is still NULL falls back to the
   * scan once and records the answer.
   * @param {string} path @returns {number|null}
   */
  _codeRowid(path) {
    const fi = /** @type {{ code_rowid: number|null } | undefined} */ (this.db.prepare("SELECT code_rowid FROM file_index WHERE path = ?").get(path));
    if (!fi) return null;
    if (fi.code_rowid != null) return fi.code_rowid > 0 ? fi.code_rowid : null;
    const w = /** @type {{ rid: number } | undefined} */ (this.db.prepare("SELECT rowid AS rid FROM docs WHERE path = ? AND source = 'file' ORDER BY rowid LIMIT 1").get(path));
    this.db.prepare("UPDATE file_index SET code_rowid = ? WHERE path = ?").run(w ? w.rid : -1, path);
    return w ? w.rid : null;
  }

  /**
   * The `docs` (code) row stored under `path`, through its pointer.
   * @param {string} path
   */
  _codeRow(path) {
    const rid = this._codeRowid(path);
    return rid == null ? undefined : this.db.prepare("SELECT path, kind, format, source, provenance, occurred_at, body FROM docs WHERE rowid = ? AND path = ?").get(rid, path);
  }

  /**
   * Delete one direct doc row by physical key through its sidecar rowid (not a doc_fts path scan). A row whose
   * sidecar has no rid yet (a foreign writer's rewrite) falls back to the scan; no sidecar row = a brand-new key.
   * @param {string} p @returns {number}
   */
  _delDirectDoc(p) {
    const ds = /** @type {{ rid: number|null } | undefined} */ (this.db.prepare("SELECT rid FROM doc_scope WHERE path = ?").get(p));
    if (!ds) return 0;
    if (ds.rid == null) return this.db.prepare("DELETE FROM doc_fts WHERE path = ? AND source = 'direct'").run(p).changes;
    return this.db.prepare("DELETE FROM doc_fts WHERE rowid = ? AND path = ? AND source = 'direct'").run(ds.rid, p).changes;
  }

  /**
   * The doc_fts rowid of the row stored under physical key `key`: a direct doc/blob via its sidecar, an indexed md
   * file via its first section row. An md file the chunker left whole (no section row) is the one case with no
   * pointer — found by scan, only when the file is actually indexed.
   * @param {string} key @returns {number|null}
   */
  _docRowid(key) {
    const find = () =>
      /** @type {{ rid: number } | undefined} */ (
        this.db.prepare("SELECT rid FROM doc_scope WHERE path = ? AND rid IS NOT NULL").get(key) ??
          this.db.prepare("SELECT doc_rowid AS rid FROM doc_sections WHERE path = ? ORDER BY doc_rowid LIMIT 1").get(key)
      );
    let r = find();
    if (!r && this.healDocScopeRid()) r = find();
    if (r) return r.rid;
    if (/\.md$/i.test(key) && this.fileHash(key) != null) {
      const w = /** @type {{ rid: number } | undefined} */ (this.db.prepare("SELECT rowid AS rid FROM doc_fts WHERE path = ? AND source = 'file' ORDER BY rowid LIMIT 1").get(key));
      return w ? w.rid : null;
    }
    return null;
  }

  /**
   * The destructive file-row clear WITHOUT its own transaction, so it can run INSIDE another one. A
   * force/self-heal rebuild folds this into {@link applyChanges}'s transaction (`clearFile: true`) so the
   * index is cleared and re-populated atomically — a concurrent reader (e.g. an MCP warm-index firing in
   * the background) sees the old complete index or the new one, never the empty window between them. File
   * rows only: written memory (`mem*`, direct `docs`, `mem_embeddings`) is never re-derivable and survives.
   * @returns {void}
   */
  _clearIndexedRows() {
    this.db.exec("DELETE FROM file_embeddings WHERE path IN (SELECT path FROM file_index)"); // before file_index is cleared
    this.db.exec("DELETE FROM doc_sections"); // file-sourced only: direct docs never have a section row
    this.db.exec("DELETE FROM docs WHERE source = 'file'");
    this.db.exec("DELETE FROM doc_fts WHERE source = 'file'");
    this.db.exec("DELETE FROM file_index");
    this.db.exec("DELETE FROM nodes");
    this.db.exec("DELETE FROM edges");
    this.db.exec("DELETE FROM git_sig");
  }

  /** Drop and recreate everything (the ≤0.1.0 self-heal rebuild — such a db predates the write path, so nothing unrecoverable exists). */
  reset() {
    this.db.exec("DROP TABLE IF EXISTS docs");
    this.db.exec("DROP TABLE IF EXISTS doc_fts");
    this.db.exec("DROP TABLE IF EXISTS file_index");
    this.db.exec("DROP TABLE IF EXISTS nodes");
    this.db.exec("DROP TABLE IF EXISTS edges");
    this.db.exec("DROP TABLE IF EXISTS git_sig");
    this.db.exec("DROP TABLE IF EXISTS file_embeddings");
    this.db.exec("DROP TABLE IF EXISTS mem_embeddings");
    this.db.exec("DROP TABLE IF EXISTS doc_sections");
    this.db.exec("DROP TABLE IF EXISTS recall_log");
    this.db.exec("DROP TABLE IF EXISTS mem");
    this.db.exec("DROP TABLE IF EXISTS mem_text");
    this.db.exec("DROP TABLE IF EXISTS doc_scope");
    this.db.exec("DROP TABLE IF EXISTS blobs");
    for (const stmt of SCHEMA) this.db.exec(stmt);
    this.db.exec(RID_INDEX);
    this.db.exec(CODE_RID_INDEX);
  }

  /**
   * The previously-indexed state, for incremental diffing.
   * @returns {Map<string, { hash: string, mtime: number, size: number }>}
   */
  loadIndex() {
    /** @type {Map<string, { hash: string, mtime: number, size: number }>} */
    const map = new Map();
    const rows = /** @type {{ path: string, content_hash: string, mtime: number, size: number }[]} */ (
      this.db.prepare("SELECT path, content_hash, mtime, size FROM file_index").all()
    );
    for (const r of rows) map.set(r.path, { hash: r.content_hash, mtime: r.mtime, size: r.size });
    return map;
  }

  /**
   * Apply an incremental change set atomically: drop deleted files, (re)insert changed
   * ones, and refresh mtimes for files whose content was unchanged.
   * @param {Changes} changes
   * @param {number} indexedAt  epoch millis to stamp on touched rows
   * @param {boolean} [recordEdits=false]  log per-chunk body changes to `chunk_edits` (slice 5a). Off
   *   for a cold/`force` build (mass insert isn't editing); on for incremental passes — see index().
   * @param {number} [stamp=0]  index-format stamp ({@link indexStamp}) written on every inserted node,
   *   so a later pass can tell which chunks a DIFFERENT-version writer produced. 0 = the reserved
   *   "rebuild me" sentinel; a real pass always passes a live stamp.
   * @param {boolean} [clearFile=false]  clear ALL prior file rows as the first step of THIS transaction
   *   (the force/self-heal rebuild). Folding the clear in here — rather than a separate `clearIndexed()`
   *   before the seconds-long chunk loop — makes the rebuild atomic: a concurrent reader never sees the
   *   empty index between the clear and the re-population (the warm-index-vs-recall race).
   */
  applyChanges({ upserts, touch, deletes }, indexedAt, recordEdits = false, stamp = 0, clearFile = false) {
    // a path is code (`docs`) or doc (`doc_fts`) by extension, never both — but delete from both so a stale
    // row can never survive a kind change.
    const delCodeByRid = this.db.prepare("DELETE FROM docs WHERE rowid = ? AND path = ?");
    const delCode = { run: (/** @type {string} */ p) => { const rid = this._codeRowid(p); if (rid != null) delCodeByRid.run(rid, p); } };
    // a file's md rows are its doc_sections rows' rowids; an md file the chunker left whole has none (found by scan, only if it was indexed before)
    const secRids = this.db.prepare("SELECT doc_rowid AS rid FROM doc_sections WHERE path = ?");
    const delByRid = this.db.prepare("DELETE FROM doc_fts WHERE rowid = ? AND source = 'file'");
    const delWhole = this.db.prepare("DELETE FROM doc_fts WHERE path = ? AND source = 'file'");
    const wasIdx = this.db.prepare("SELECT 1 FROM file_index WHERE path = ?");
    const delDocRow = {
      run: (/** @type {string} */ p) => {
        const rids = /** @type {{ rid: number }[]} */ (secRids.all(p));
        for (const r of rids) delByRid.run(r.rid);
        if (!rids.length && /\.md$/i.test(p) && wasIdx.get(p)) delWhole.run(p);
      },
    };
    const delDoc = { run: (/** @type {string} */ p) => (delCode.run(p), delDocRow.run(p)) };
    const delSec = this.db.prepare("DELETE FROM doc_sections WHERE path = ?");
    const insSec = this.db.prepare(
      "INSERT INTO doc_sections(doc_rowid, path, node_id, dim, vec) VALUES (@rid, @path, @node_id, @dim, @vec)"
    );
    const delIdx = this.db.prepare("DELETE FROM file_index WHERE path = ?");
    // indexed files are always source='file' with no provenance/occurred_at (those are write-path
    // metadata — slice 7 §3.2). Written memory uses a separate insert path (`writeMemory`).
    const insCodeRow = this.db.prepare(
      "INSERT INTO docs(path, kind, format, source, provenance, occurred_at, body) " +
        "VALUES (@path, @kind, @format, 'file', NULL, NULL, @body)"
    );
    const insDocRow = this.db.prepare(
      "INSERT INTO doc_fts(path, kind, format, source, provenance, occurred_at, body) " +
        "VALUES (@path, @kind, @format, 'file', NULL, NULL, @body)"
    );
    const insDoc = { run: (/** @type {{ path: string, kind: string, format: string, body: string }} */ r) => (r.kind === "doc" ? insDocRow : insCodeRow).run(r) };
    const upIdx = this.db.prepare(
      "INSERT INTO file_index(path, content_hash, mtime, size, indexed_at, code_rowid) VALUES (@path, @hash, @mtime, @size, @indexed_at, @code_rowid) " +
        "ON CONFLICT(path) DO UPDATE SET content_hash = excluded.content_hash, mtime = excluded.mtime, size = excluded.size, indexed_at = excluded.indexed_at, code_rowid = excluded.code_rowid"
    );
    const touchIdx = this.db.prepare("UPDATE file_index SET mtime = @mtime WHERE path = @path");
    const delNodes = this.db.prepare("DELETE FROM nodes WHERE path = ?");
    const insNode = this.db.prepare(
      "INSERT INTO nodes(path, kind, format, symbol, node_type, start_line, end_line, body, stamp) " +
        "VALUES (@path, @kind, @format, @symbol, @node_type, @start_line, @end_line, @body, @stamp)"
    );
    // slice 5a: a chunk is "edited" when its (symbol, body) is not among the file's prior nodes —
    // covers both a modified body and a newly-added chunk. `prevNodes` is read BEFORE delNodes drops
    // them (below). `chunkKey` collapses null symbols to "" so identity matches the stored row.
    const prevNodes = this.db.prepare("SELECT symbol, body FROM nodes WHERE path = ?");
    const insEdit = this.db.prepare("INSERT INTO chunk_edits(path, symbol, kind, ts) VALUES (@path, @symbol, @kind, @ts)");
    const chunkKey = (/** @type {string|null} */ symbol, /** @type {string} */ body) => `${symbol ?? ""}\0${body}`;
    // import edges are owned by their source file: refreshed when the importer is re-indexed,
    // and on delete dropped from BOTH ends so no edge dangles to a removed file.
    const delEdgesOf = this.db.prepare("DELETE FROM edges WHERE src_path = ? OR dst_path = ?");
    const delEdgesSrc = this.db.prepare("DELETE FROM edges WHERE type = 'import' AND src_path = ?");
    const insEdge = this.db.prepare("INSERT INTO edges(type, src_path, dst_path) VALUES ('import', @src, @dst)");
    const delGit = this.db.prepare("DELETE FROM git_sig WHERE path = ?");
    const upGit = this.db.prepare(
      "INSERT INTO git_sig(path, commits, last_commit) VALUES (@path, @commits, @last) " +
        "ON CONFLICT(path) DO UPDATE SET commits = excluded.commits, last_commit = excluded.last_commit"
    );
    const delEmb = this.db.prepare("DELETE FROM file_embeddings WHERE path = ?");

    const tx = this.db.transaction(() => {
      // force/self-heal rebuild: clear every prior file row FIRST, atomically with the re-insert below,
      // so a concurrent reader never observes the empty index (the per-path deletes in the upsert loop
      // then re-clear each touched path, harmlessly). `upserts` already holds every current file here.
      if (clearFile) this._clearIndexedRows();
      for (const p of deletes) {
        delDoc.run(p);
        delSec.run(p);
        delIdx.run(p);
        delNodes.run(p);
        delEdgesOf.run(p, p);
        delGit.run(p);
        delEmb.run(p);
      }
      for (const u of upserts) {
        // slice 5a: snapshot prior chunk identities before they're dropped, so the node insert below
        // can tell which chunks are new/modified this pass. Only when recording (incremental passes).
        const prevKeys = recordEdits
          ? new Set(
              /** @type {{ symbol: string|null, body: string }[]} */ (prevNodes.all(u.path)).map((r) => chunkKey(r.symbol, r.body))
            )
          : null;
        delDoc.run(u.path); // replace any prior row for this path
        delSec.run(u.path);
        delNodes.run(u.path);
        delEdgesSrc.run(u.path); // this file's outgoing import edges are about to be re-derived
        // code-aware FTS body (§5 mechanism 3): identifier-split + path + symbol names folded
        // in by `indexBody`. Symbol names (already in body) repeated as `extra` so a file's own
        // declarations get a small term-frequency lift over names it merely references.
        const extra = /** @type {string[]} */ ((u.nodes ?? []).map((c) => (c.quiet ? null : c.symbol)).filter(Boolean));
        // indexed md → one `docs` row PER heading section (each with its own line range + vector, via
        // `doc_sections`); everything else (code, md the chunker returned nothing for) stays one row per file.
        const sectioned = u.kind === "doc" && u.format === "md" && (u.nodes?.length ?? 0) > 0;
        const row = sectioned ? null : insDoc.run({ path: u.path, kind: u.kind, format: u.format, body: indexBody({ path: u.path, body: u.body, extra }) });
        upIdx.run({ path: u.path, hash: u.hash, mtime: u.mtime, size: u.size, indexed_at: indexedAt, code_rowid: row && u.kind !== "doc" ? Number(row.lastInsertRowid) : -1 });
        for (const c of u.nodes ?? []) {
          const nodeId = insNode.run({ path: u.path, kind: u.kind, format: u.format, symbol: c.symbol, node_type: c.nodeType, start_line: c.startLine, end_line: c.endLine, body: c.text, stamp }).lastInsertRowid;
          if (sectioned) {
            const rid = insDoc.run({ path: u.path, kind: u.kind, format: u.format, body: indexBody({ path: u.path, body: c.text, extra: [] }) }).lastInsertRowid;
            insSec.run({ rid, path: u.path, node_id: nodeId, dim: null, vec: null });
          }
          // slice 5a: a chunk whose (symbol, body) wasn't in the prior set is new or modified — record it.
          if (prevKeys && !prevKeys.has(chunkKey(c.symbol, c.text))) {
            insEdit.run({ path: u.path, symbol: c.symbol, kind: u.kind, ts: indexedAt });
          }
        }
        for (const dst of u.edges ?? []) insEdge.run({ src: u.path, dst });
        // git activity grounding (gitsig.js). Store a row only when the file has commit history;
        // no history (non-git tree, or a tracked-but-uncommitted file) → no row → recall `git: null`.
        if (u.git) upGit.run({ path: u.path, commits: u.git.commits, last: u.git.lastCommit });
        else delGit.run(u.path);
        // a changed file's old vector is stale; the backfill re-embeds it after this commit.
        delEmb.run(u.path);
      }
      for (const t of touch) touchIdx.run({ path: t.path, mtime: t.mtime });
    });
    tx();
  }

  /**
   * Write one directly-authored memory — a fact/episode/doc with no file behind it (slice 7, §3.2).
   * Upsert by `id` (the row's `path`/key): replaces any prior **direct** row with the same id, and
   * **never** clobbers an indexed (`source='file'`) row. Always `source='direct'`, so the incremental
   * index sweep — whose `deletes` come only from `file_index` keys — structurally can't touch it.
   * Stored **whole** (no chunking); the FTS body is identifier-split like any other (`indexBody`).
   * `meta` (RT-3 #3) is an opaque JSON string stored verbatim in the sealed `mem_meta` table and
   * never indexed; `null`/omitted clears any prior meta (the row reflects the latest write, like
   * `mem_text`). `scope`/`expiresAt` (multis M3 R2/R5) tag a DIRECT `doc` row in the `doc_scope`
   * sidecar — both NULL = global/forever; ignored for `fact`/`episode` (those scope via `mem_scope`).
   * `owner` (multis M4) is the per-call fact/episode owner: when present it OVERRIDES the instance owner
   * (so one instance fences memory per tenant), when omitted (`undefined`) it falls back to the instance
   * owner (legacy); `null` writes the shared tier deliberately. Ignored for direct `doc`/blob.
   * @param {{ id: string, text: string, kind: string, format: string, provenance: string|null, occurredAt: number|null, meta?: string|null, embedding?: Float32Array, scope?: string|null, expiresAt?: number|null, createdAt?: number|null, owner?: string|null }} m
   */
  writeMemory(m) {
    const isMem = MEM_KINDS.has(m.kind);
    // owner is PER-CALL (multis M4): `m.owner` (resolved by the facade from a scoped/explicit write)
    // OVERRIDES the instance owner; `undefined` (legacy single-tenant) falls back to this instance's.
    const wOwner = m.owner !== undefined ? m.owner : this.owner;
    // physical key (W4): a fact/episode folds its owner into the key (`owner\x1Fid`) so two tenants'
    // same id are DISTINCT rows. A direct DOC row folds its doc `scope` in its OWN key namespace
    // ({@link docKey}: `scope\x1Eid`; GLOBAL/unscoped = `\x1Eid`) — else tenant B's same-named upload would delete
    // tenant A's row, and a doc would share sidecar rows with a same-id fact. The
    // separate `doc_scope` column stays the read fence (defense-in-depth, as `mem_scope.owner` is on the
    // memory axis). The FTS body still tokenizes the PUBLIC id (`indexBody({ path: m.id })`) — folding the
    // prefix into the search surface would let a query match on the tenant name.
    const key = isMem ? memKey(wOwner, m.id) : docKey(m.scope ?? null, m.id);
    // both reserved separators are illegal in ANY written id (not just mem): `memId` decodes every returned
    // path, so a separator in a doc/blob id would be silently mangled on the way out. Guard the owner/scope
    // too — a separator there could forge another tenant's key.
    assertNoMemSep(m.id, "a written id");
    assertNoMemSep(isMem ? wOwner : m.scope, "an owner/scope");
    const tx = this.db.transaction(() => {
      // route by kind (§5.1): fact/episode → the stemmed `mem` table; direct `doc` → `docs`
      // (one kind = one ranking domain, so a direct FAQ ranks against file docs, unstemmed).
      if (isMem) {
        this.db.prepare("DELETE FROM mem WHERE path = ?").run(key);
        this.db
          .prepare("INSERT INTO mem(path, kind, format, provenance, occurred_at, body) VALUES (@path, @kind, @format, @provenance, @occurred_at, @body)")
          .run({ path: key, kind: m.kind, format: m.format, provenance: m.provenance, occurred_at: m.occurredAt, body: indexBody({ path: m.id, body: m.text }) });
        // scope (§4.4): scope is runtime IDENTITY (who wrote it, in which run), not caller content.
        // `fact` is owner-scoped (durable, cross-session); `episode` adds the instance session
        // (volatile, own-run; single-dim tenancy keeps session instance-bound). Refresh by delete-then-
        // insert (mirrors meta). The row is written UNCONDITIONALLY (multis M4 R3) — even an ownerless,
        // sessionless fact gets one — because `created_at` must exist for EVERY mem row to order
        // `recentMemoryMem`. A `owner=NULL, session=NULL` row stays byte-identical to the old "no row"
        // under every fence: each predicate keys on `s.owner`/`s.session` VALUES (all null-tolerant LEFT
        // JOINs, plus the GLOBAL forget's `s.owner IS NULL`), never on row existence. `owner` is ALSO
        // stored here (redundant with the key prefix) because every LIST/search fence keys on this
        // COLUMN, not the path — so those queries stay untouched by W4. `created_at` is the write time
        // (a re-`remember` of the same id refreshes it → the updated fact ranks newest).
        const sSession = m.kind === "episode" ? this.session : null;
        this.db.prepare("DELETE FROM mem_scope WHERE path = ?").run(key);
        this.db
          .prepare("INSERT INTO mem_scope(path, owner, session, created_at) VALUES (?, ?, ?, ?)")
          .run(key, wOwner, sSession, m.createdAt ?? null);
      } else {
        this._delDirectDoc(key);
        const ins = this.db
          .prepare(
            "INSERT INTO doc_fts(path, kind, format, source, provenance, occurred_at, body) " +
              "VALUES (@path, @kind, @format, 'direct', @provenance, @occurred_at, @body)"
          )
          .run({ path: key, kind: m.kind, format: m.format, provenance: m.provenance, occurred_at: m.occurredAt, body: indexBody({ path: m.id, body: m.text }) });
        // per-upload sidecar (R2/R5 scope/expiry + recentMemory created_at): refresh by delete-then-insert.
        // Always written for a direct doc (created_at must exist); a NULL/NULL scope/expiry row stays
        // identical to absent under the recall LEFT JOIN.
        this.setDocScope(key, m.scope ?? null, m.expiresAt ?? null, m.createdAt ?? null, ins.lastInsertRowid);
      }
      // raw text alongside the searchable surface (slice 9): the FTS body is processed
      // (indexBody) and there is no file behind a written row, so this is the only copy
      // `getItem` can hand back verbatim. Keyed by the same physical `key` as the row above.
      this.db
        .prepare("INSERT INTO mem_text(path, text) VALUES (@path, @text) ON CONFLICT(path) DO UPDATE SET text = excluded.text")
        .run({ path: key, text: m.text });
      // sealed opaque metadata (RT-3 #3): upsert when supplied, else clear any prior — the row tracks
      // the latest write. Stored verbatim, read by no FTS/ranking path.
      if (m.meta != null) {
        this.db
          .prepare("INSERT INTO mem_meta(path, meta) VALUES (@path, @meta) ON CONFLICT(path) DO UPDATE SET meta = excluded.meta")
          .run({ path: key, meta: m.meta });
      } else {
        this.db.prepare("DELETE FROM mem_meta WHERE path = ?").run(key);
      }
      if (m.embedding) {
        this.db
          .prepare("INSERT INTO mem_embeddings(path, dim, vec) VALUES (@path, @dim, @vec) ON CONFLICT(path) DO UPDATE SET dim = excluded.dim, vec = excluded.vec")
          .run({ path: key, dim: m.embedding.length, vec: Buffer.from(m.embedding.buffer, m.embedding.byteOffset, m.embedding.byteLength) });
      } else {
        this.db.prepare("DELETE FROM mem_embeddings WHERE path = ?").run(key);
      }
    });
    tx();
  }

  /**
   * Set the per-upload lifecycle (scope/expiry/created_at) of a direct doc/blob row (multis M3 R2/R5 +
   * recentMemory). Refresh by delete-then-insert. A row is now written UNCONDITIONALLY — even an unscoped,
   * never-expiring upload gets one — because `created_at` must exist for every direct doc to order
   * recentMemory. A `scope=NULL, expires_at=NULL` row is byte-identical to the old "no row" under the
   * recall/get LEFT JOIN (still global/forever), so the fence is unchanged; only `created_at` is new.
   * `createdAt` is the caller's write clock (threaded from the facade, like `writeStash`), refreshed on
   * every re-write so a re-ingest reads as more recent.
   * @param {string} id @param {string|null} scope @param {number|null} expiresAt @param {number|null} createdAt @param {number|bigint|null} [rid] the row's doc_fts rowid
   */
  setDocScope(id, scope, expiresAt, createdAt = null, rid = null) {
    this.db.prepare("DELETE FROM doc_scope WHERE path = ?").run(id);
    this.db.prepare("INSERT INTO doc_scope(path, scope, expires_at, created_at, rid) VALUES (?, ?, ?, ?, ?)").run(id, scope, expiresAt, createdAt, rid);
  }

  /**
   * Store an uploaded file BYTE-EXACT (multis M3 R3) — the non-chunkable ingest path. The bytes go to
   * the `blobs` BLOB column verbatim (POC-proven round-trip; TEXT would mangle non-UTF8); a direct
   * `docs` row carries ONLY the filename as its FTS body, so recall finds the file by NAME without ever
   * parsing or chunking the bytes. `get(id)` returns the original bytes. Upsert by `id` (drops any prior
   * direct row + blob for that id first). Scope/expiry ride the same `doc_scope` sidecar as docs; `meta`
   * is the sealed `mem_meta` passthrough (small tags only). Never embedded (bytes aren't meaning-searchable).
   * @param {{ id: string, bytes: Uint8Array, filename: string, format: string, meta?: string|null, scope?: string|null, expiresAt?: number|null, createdAt?: number|null }} b
   */
  writeBlob(b) {
    assertNoMemSep(b.id, "a written id"); // reserved separator illegal in any id (memId decodes every returned path)
    assertNoMemSep(b.scope, "an owner/scope");
    const key = docKey(b.scope ?? null, b.id); // scope-qualified doc key, exactly as a written doc (see writeMemory)
    const bytes = Buffer.isBuffer(b.bytes) ? b.bytes : Buffer.from(b.bytes);
    const tx = this.db.transaction(() => {
      this._delDirectDoc(key);
      // FTS body = the FILENAME only (folded through indexBody like any other body); never the bytes.
      const bi = this.db
        .prepare(
          "INSERT INTO doc_fts(path, kind, format, source, provenance, occurred_at, body) " +
            "VALUES (@path, 'doc', @format, 'direct', NULL, NULL, @body)"
        )
        .run({ path: key, format: b.format, body: indexBody({ path: b.id, body: b.filename }) });
      this.db
        .prepare("INSERT INTO blobs(path, bytes, filename) VALUES (@path, @bytes, @filename) ON CONFLICT(path) DO UPDATE SET bytes = excluded.bytes, filename = excluded.filename")
        .run({ path: key, bytes, filename: b.filename });
      this.setDocScope(key, b.scope ?? null, b.expiresAt ?? null, b.createdAt ?? null, bi.lastInsertRowid);
      if (b.meta != null) {
        this.db.prepare("INSERT INTO mem_meta(path, meta) VALUES (@path, @meta) ON CONFLICT(path) DO UPDATE SET meta = excluded.meta").run({ path: key, meta: b.meta });
      } else {
        this.db.prepare("DELETE FROM mem_meta WHERE path = ?").run(key);
      }
    });
    tx();
  }

  /**
   * Park a payload in the keyed agent-context store (R-C4 restorable compression). Unlike written
   * memory, a stash is NEVER indexed — it goes into no FTS table, so recall can't surface it on any
   * kind — and NEVER pruned; it is addressable only by exact `id` (via {@link getItem}) and lives
   * until an explicit {@link forgetMemory}. The durable half of "drop the payload, keep a handle":
   * the agent clears a large tool result from its window and rehydrates it by id on demand. Upsert
   * by `id`. Deletion is {@link evictStash} (NOT `forgetMemory`, which is memory-only).
   * @param {{ id: string, text: string, createdAt: number }} s
   */
  writeStash(s) {
    this.db
      .prepare("INSERT INTO stash(path, text, created_at) VALUES (@path, @text, @created_at) ON CONFLICT(path) DO UPDATE SET text = excluded.text, created_at = excluded.created_at")
      .run({ path: s.id, text: s.text, created_at: s.createdAt });
  }

  /**
   * Peek a stashed payload (R-I3 handle / lazy-load): a lightweight head+tail preview of a parked blob
   * WITHOUT rehydrating it. Returns the `head` (first {@link STASH_HEAD} chars), the `tail` (last
   * {@link STASH_TAIL} chars — empty unless the middle is actually elided), the true byte `bytes`, and
   * the parked-at timestamp — all computed in SQL via first-N / last-N `substr` + `length(CAST(text AS
   * BLOB))`. The win is the BOUNDED RESULT: only ~head+tail bytes cross back to the caller, so the
   * payload stays out of its context/token budget (the point of a lazy-load handle). It is *not* a
   * DB-time win — SQLite reads the full column to slice it, so peek's compute scales with payload size.
   * Head+tail because a payload's conclusion (exit code, failing frame, closing structure) lives at the
   * end. `bytes` is the OCTET length, not `length(text)` (chars — wrong for multibyte). `truncated`
   * flags that the preview omits a middle span; the full body is one {@link getItem} away. Stash-only —
   * recall owns ranked retrieval over memory. Null for an unknown id.
   * @param {string} id
   * @returns {{ id: string, bytes: number, head: string, tail: string, createdAt: number, truncated: boolean } | null}
   */
  peekStash(id) {
    const r = /** @type {{ bytes: number, chars: number, head: string, tail: string, created_at: number } | undefined} */ (
      this.db
        .prepare("SELECT length(CAST(text AS BLOB)) AS bytes, length(text) AS chars, substr(text, 1, ?) AS head, substr(text, ?) AS tail, created_at FROM stash WHERE path = ?")
        .get(STASH_HEAD, -STASH_TAIL, id)
    );
    if (!r) return null;
    // tail only when a genuine middle gap exists — otherwise head already holds the whole payload and a
    // tail would just duplicate its end. truncated = the head alone misses content (chars beyond HEAD).
    const gapped = r.chars > STASH_HEAD + STASH_TAIL;
    return { id, bytes: r.bytes, head: r.head, tail: gapped ? r.tail : "", createdAt: r.created_at, truncated: r.chars > STASH_HEAD };
  }

  /**
   * Evict parked stash payloads (R-C4 housekeeping) — the stash deleter, split from {@link forgetMemory}
   * so a bulk age/size sweep can NEVER reach durable written memory: **only the `stash` table is touched.**
   * Exactly one selector per call: `{ id }` (one payload), `{ olderThan }` (epoch-ms floor — drop anything
   * parked before it, via `created_at <`), or `{ maxCount }` (keep the newest N by `created_at`, evict the
   * rest). Also cleans any `fetch` recall_log rows a {@link getItem} left on an evicted id (parity with the
   * old forget cascade). Returns rows removed. (Ties on `created_at` under `maxCount` keep an arbitrary
   * member of the tie — the *count* held is exact, which is all a janitor needs.)
   * @param {{ id?: string, olderThan?: number, maxCount?: number }} sel
   * @returns {number}
   */
  evictStash(sel) {
    if (this.pending) return 0; // an empty stand-in has nothing to delete (and must not create the file)
    /** @type {string} */ let where;
    /** @type {(string | number)[]} */ let params;
    if (sel.id != null) (where = "WHERE path = ?"), (params = [sel.id]);
    else if (sel.olderThan != null) (where = "WHERE created_at < ?"), (params = [sel.olderThan]);
    else if (sel.maxCount != null) (where = "WHERE path IN (SELECT path FROM stash ORDER BY created_at DESC LIMIT -1 OFFSET ?)"), (params = [sel.maxCount]);
    else throw new Error("evictStash: a selector is required (id, olderThan, or maxCount)");
    const tx = this.db.transaction(() => {
      const paths = /** @type {{ path: string }[]} */ (this.db.prepare(`SELECT path FROM stash ${where}`).all(...params)).map((r) => r.path);
      const removed = this.db.prepare(`DELETE FROM stash ${where}`).run(...params).changes;
      const delLog = this.db.prepare("DELETE FROM recall_log WHERE path = ?");
      for (const p of paths) delLog.run(p);
      return removed;
    });
    return tx();
  }

  /**
   * Forget directly-written memory — by `id`, or by query (`kind` and/or `provenance`) for bulk human
   * invalidation (§3.2). **Only ever removes `source='direct'` rows**, so an indexed file is never
   * touched. Cleans the row's raw text, embedding + recall-log alongside it. Returns rows removed.
   * @param {{ id?: string, idPrefix?: string, kind?: string, provenance?: string, ownerFenced?: boolean, owner?: string | null }} sel
   *   `idPrefix` matches a base id and all `<base>#<n>` rows under it — the clean-re-ingest handle
   *   for a multi-segment document ({@link LiteCtx#ingest}); still direct-rows-only.
   *   `ownerFenced` (multis M4) routes a tenant-scoped delete (memory axis; the doc axis too for a precise
   *   id/idPrefix or `kind:'doc'`) — see {@link forgetMemoryByOwner}.
   * @returns {number}
   */
  forgetMemory(sel) {
    if (this.pending) return 0; // an empty stand-in has nothing to delete (and must not create the file)
    if (sel.ownerFenced) return this.forgetMemoryByOwner(sel.owner ?? null, sel.kind, sel.id != null || sel.idPrefix != null ? { id: sel.id, idPrefix: sel.idPrefix } : undefined);
    /** @type {Record<string, string>} */
    const params = {};
    // W4: a fact/episode key folds in the owner (`owner\x1Fid`) and a direct doc key its scope (`scope\x1Eid`,
    // `\x1Eid` global), so an owner-blind precise delete must match on the PUBLIC id (everything after the first
    // separator — the same decode as {@link memId}). An owner-blind `forget('id')` reaches every tenant's copy of
    // that id (the same cross-tenant reach the owner-blind `{ kind }` delete already has).
    const PUB_ID = "CASE WHEN instr(path, char(31)) > 0 THEN substr(path, instr(path, char(31)) + 1) WHEN instr(path, char(30)) > 0 THEN substr(path, instr(path, char(30)) + 1) ELSE path END";
    /** @returns {string[]} */
    const build = () => {
      /** @type {string[]} */
      const clauses = [];
      if (sel.id != null) clauses.push(`${PUB_ID} = @id`);
      if (sel.idPrefix != null) clauses.push(`(${PUB_ID} = @idExact OR ${PUB_ID} LIKE @idLike ESCAPE '\\')`); // the base id OR any `<base>#<segment>` row, on the public id
      if (sel.kind != null) clauses.push("kind = @kind");
      if (sel.provenance != null) clauses.push("provenance = @provenance");
      return clauses;
    };
    if (sel.id != null) params.id = sel.id;
    if (sel.idPrefix != null) {
      params.idExact = sel.idPrefix;
      params.idLike = sel.idPrefix.replace(/[\\%_]/g, "\\$&") + "#%"; // escape LIKE metachars
    }
    if (sel.kind != null) params.kind = sel.kind;
    if (sel.provenance != null) params.provenance = sel.provenance;
    const memClauses = build();
    // Refuse an empty selector. With no clause the `mem` condition would degrade to `1=1` and wipe
    // ALL written memory — a destructive default no caller should be able to ask for by omission.
    // The public `forget()` wrapper already guards this; enforcing it here too means a bare selector
    // is unexpressible at the store layer (defense in depth — the only "delete everything" is the
    // explicit `reset()`).
    if (memClauses.length === 0) {
      throw new Error("forgetMemory: a selector is required (id, kind, and/or provenance) — refusing to delete all memory");
    }
    // both written-memory homes (§5.1): the stemmed `mem` table (facts/episodes — all direct by
    // construction) and `doc_fts` rows guarded by source='direct' (directly-written docs only).
    const docsCond = ["source = 'direct'", ...memClauses].join(" AND ");
    const memCond = memClauses.join(" AND ");
    // direct docs are reached through their sidecar's doc_fts rowid — never a scan of every body; an id selector also
    // seeks the sidecar's public-id index (the same expression as `doc_scope_pub`)
    this.healDocScopeRid();
    const docRids = `SELECT rid FROM doc_scope WHERE rid > 0${sel.id != null ? " AND substr(path, instr(path, char(30)) + 1) = @id" : ""}`;
    const tx = this.db.transaction(() => {
      const docRows = /** @type {{ rid: number, path: string }[]} */ (this.db.prepare(`SELECT rowid AS rid, path FROM doc_fts WHERE rowid IN (${docRids}) AND ${docsCond}`).all(params));
      const paths = [
        ...docRows,
        .../** @type {{ path: string }[]} */ (this.db.prepare(`SELECT path FROM mem WHERE ${memCond}`).all(params)),
      ].map((r) => r.path);
      const delDocRid = this.db.prepare("DELETE FROM doc_fts WHERE rowid = ?");
      const removed = docRows.reduce((n, r) => n + delDocRid.run(r.rid).changes, 0) + this.db.prepare(`DELETE FROM mem WHERE ${memCond}`).run(params).changes;
      // NB: `forget` is MEMORY-ONLY. Stash deletion lives in {@link evictStash} (R-C4 housekeeping),
      // split out so a bulk age/size sweep can never reach a durable fact — see §10.5 / CE-PRD R-G7.
      const delText = this.db.prepare("DELETE FROM mem_text WHERE path = ?");
      const delMeta = this.db.prepare("DELETE FROM mem_meta WHERE path = ?");
      const delScope = this.db.prepare("DELETE FROM mem_scope WHERE path = ?");
      const delDocScope = this.db.prepare("DELETE FROM doc_scope WHERE path = ?"); // R2/R5 sidecar
      const delBlob = this.db.prepare("DELETE FROM blobs WHERE path = ?"); // R3 bytes (forget reclaims them)
      const delEmb = this.db.prepare("DELETE FROM mem_embeddings WHERE path = ?");
      const delLog = this.db.prepare("DELETE FROM recall_log WHERE path = ?");
      for (const p of paths) (delText.run(p), delMeta.run(p), delScope.run(p), delDocScope.run(p), delBlob.run(p), delEmb.run(p), delLog.run(p));
      return removed;
    });
    return tx();
  }

  /**
   * Tenant-fenced memory forget (multis M4) — the delete-side mirror of the {@link recallMemory} owner
   * fence. Deletes `fact`+`episode` rows for exactly ONE owner, plus their sidecars (`mem_text`/
   * `mem_meta`/`mem_scope`/embeddings/`recall_log`). **MEM-AXIS by default**: a bare / `kind`-narrowed-to-fact|episode
   * tenant wipe never touches `docs`, the stash, or another owner's rows. The DOC axis (a tenant's uploaded/written docs,
   * keyed `scope\x1Eid`, fenced on `doc_scope.scope`) is reached only by an explicit `kind:'doc'` or a precise
   * `{id|idPrefix}` — with the same strict-owner rule, and never the indexed (`source='file'`) md rows.
   *
   * **A tenant forget is the STRICTER `s.owner = @owner`, NOT the read fence's `owner IS NULL OR owner =
   * @owner`.** A tenant reads its rows ∪ the shared tier, but must DELETE only its own — a tenant forget
   * that also matched `owner IS NULL` would wipe the shared/global memory for everyone. A GLOBAL forget
   * (`owner === null`) deletes ONLY the shared tier via `s.owner IS NULL` — a LEFT JOIN, matching both a
   * present `owner=NULL` row (every mem row now carries one for `created_at`, multis M4 R3) and any legacy
   * row with no `mem_scope` entry. The predicate keys on the owner VALUE, not row existence, so it is
   * unchanged by the unconditional write. "Delete every owner" is intentionally unexpressible here — that
   * is {@link reset}'s job.
   *
   * **Feature B (0.27.0) — a fenced delete-BY-KEY.** With `precise` (`{ id }` / `{ idPrefix }`) this
   * deletes exactly one tenant's row(s) by id, tenant-fenced — the delete-side mirror of the W4
   * `(scope, id)` upsert. The fence is STRUCTURAL: it matches the owner-qualified physical key
   * `memKey(owner, id)`, so a foreign tenant's row (a different owner prefix — or the bare id for the
   * GLOBAL tier) is unmatchable, not policy-filtered → 0 removed, exactly like a cross-tenant `get`.
   * The redundant `mem_scope.owner` fence (`scopePred`) stays as defense-in-depth (path prefix and
   * column must agree by construction). Without `precise`, the whole-tenant wipe (unchanged).
   *
   * @param {string | null} owner  a tenant `mem_scope.owner`, or `null` for the GLOBAL/shared tier
   * @param {string} [kind]  optional narrow to one kind (e.g. just `episode`); omitted → both
   * @param {{ id?: string, idPrefix?: string }} [precise]  Feature B: a fenced delete-by-key (id, or an
   *   id + its `#segment` rows); omitted → the whole-tenant wipe
   * @returns {number}
   */
  forgetMemoryByOwner(owner, kind, precise) {
    if (this.pending) return 0; // an empty stand-in has nothing to delete (and must not create the file)
    /** @type {Record<string, string>} */
    const params = {};
    // tenant → exact owner (JOIN); GLOBAL/ownerless → owner IS NULL (LEFT JOIN, matching a present
    // owner=NULL row or a legacy entry-less row). Either way the predicate selects ONLY the named tier.
    const scopePred =
      owner == null
        ? "LEFT JOIN mem_scope s ON s.path = m.path WHERE s.owner IS NULL"
        : ((params.owner = owner), "JOIN mem_scope s ON s.path = m.path WHERE s.owner = @owner");
    let kindPred = "";
    if (kind != null) (kindPred = " AND m.kind = @kind"), (params.kind = kind);
    // Feature B: fence a precise delete on the owner-qualified physical key. `memKey(owner, id)` folds
    // the owner into the key, so this alone identifies exactly the one tenant's row (bare `id` for the
    // GLOBAL tier); the `#segment` rows of a multi-segment id ride the idPrefix LIKE (escaped).
    let idPred = "";
    if (precise?.id != null) (idPred = " AND m.path = @physId"), (params.physId = memKey(owner, precise.id));
    else if (precise?.idPrefix != null) {
      const base = memKey(owner, precise.idPrefix);
      idPred = " AND (m.path = @physExact OR m.path LIKE @physLike ESCAPE '\\')";
      params.physExact = base;
      params.physLike = base.replace(/[\\%_]/g, "\\$&") + "#%";
    }
    const selectSql = `SELECT m.path FROM mem m ${scopePred}${kindPred}${idPred}`;
    // DOC axis (direct docs/ingest segments/blobs, keyed `scope\x1Eid` in their own key namespace): reached by a precise
    // `{id|idPrefix}` delete (an id names a thing on either axis) or an explicit `kind:'doc'` wipe; a bare/`fact`/
    // `episode` tenant wipe stays memory-only (the documented 0.22.0 contract). The same STRICT tenant rule as above:
    // `doc_scope.scope = @owner` (never `IS NULL` too — that would wipe the shared tier), GLOBAL → `scope IS NULL`
    // only. The key match (`docKeyPred`) and the `doc_scope` predicate are two independent locks. Indexed
    // (`source='file'`) md rows are never selected.
    const docAxis = kind === "doc" || (kind == null && (precise?.id != null || precise?.idPrefix != null));
    const docScopePred = owner == null ? "WHERE d.scope IS NULL" : "WHERE d.scope = @owner";
    // the doc key space is its own ({@link docKey}) — the fact key (`idPred`) must never be reused on the doc axis
    let docKeyPred = "";
    if (precise?.id != null) (docKeyPred = " AND d.path = @docId"), (params.docId = docKey(owner, precise.id));
    else if (precise?.idPrefix != null) {
      const dbase = docKey(owner, precise.idPrefix);
      // the range pins the tenant's key space (`scope\x1E…`, an exact-case match — `d.scope = @owner` already demands it) so the path
      // index can seek; LIKE stays the test on the id part, ASCII-case-insensitive exactly as before
      docKeyPred = " AND d.path >= @docLo AND d.path < @docHi AND (d.path = @docExact OR d.path LIKE @docLike ESCAPE '\\')";
      params.docLo = docKey(owner, "");
      params.docHi = (owner ?? "") + "\x1f"; // one past `\x1E`
      params.docExact = dbase;
      params.docLike = dbase.replace(/[\\%_]/g, "\\$&") + "#%";
    }
    const docSql = `SELECT d.path FROM doc_scope d ${docScopePred}${docKeyPred}`; // doc_scope = one row per direct doc (path-indexed)
    const tx = this.db.transaction(() => {
      const paths = /** @type {{ path: string }[]} */ (this.db.prepare(selectSql).all(params)).map((r) => r.path);
      const docPaths = docAxis ? /** @type {{ path: string }[]} */ (this.db.prepare(docSql).all(params)).map((r) => r.path) : [];
      if (!paths.length && !docPaths.length) return 0;
      const del = this.db.prepare("DELETE FROM mem WHERE path = ?");
      const delText = this.db.prepare("DELETE FROM mem_text WHERE path = ?");
      const delMeta = this.db.prepare("DELETE FROM mem_meta WHERE path = ?");
      const delScope = this.db.prepare("DELETE FROM mem_scope WHERE path = ?");
      const delDocScope = this.db.prepare("DELETE FROM doc_scope WHERE path = ?");
      const delBlob = this.db.prepare("DELETE FROM blobs WHERE path = ?");
      const delEmb = this.db.prepare("DELETE FROM mem_embeddings WHERE path = ?");
      const delLog = this.db.prepare("DELETE FROM recall_log WHERE path = ?");
      let removed = 0;
      for (const p of paths) ((removed += del.run(p).changes), delText.run(p), delMeta.run(p), delScope.run(p), delEmb.run(p), delLog.run(p));
      for (const p of docPaths) ((removed += this._delDirectDoc(p)), delDocScope.run(p), delBlob.run(p), delText.run(p), delMeta.run(p), delEmb.run(p), delLog.run(p));
      return removed;
    });
    return tx();
  }

  /**
   * Reclaim expired direct doc/blob rows (multis M3 R5) — the retention sweep's mechanism (the consumer
   * owns the schedule; litectx owns the delete). Drops every row whose `doc_scope.expires_at <= now`
   * across `docs` + `doc_scope` + `blobs` + `mem_text`/`mem_meta` + embeddings + `recall_log`, so a
   * single store leaves NO orphaned bytes. Recall/get already EXCLUDE expired rows live (so a row is
   * invisible the instant it expires, before any purge); `purge` is what actually frees the storage.
   * Touches only rows with a non-NULL `expires_at` that has passed — `null`-expiry (keep-forever) and
   * file-indexed rows are never reached. Returns rows removed.
   * @param {number} now  epoch ms — the cutoff; rows with `expires_at <= now` are reclaimed
   * @returns {number}
   */
  purge(now) {
    if (this.pending) return 0;
    const tx = this.db.transaction(() => {
      const dead = /** @type {{ path: string }[]} */ (
        this.db.prepare("SELECT path FROM doc_scope WHERE expires_at IS NOT NULL AND expires_at <= ?").all(now)
      ).map((r) => r.path);
      if (!dead.length) return 0;
      const delDocScope = this.db.prepare("DELETE FROM doc_scope WHERE path = ?");
      const delBlob = this.db.prepare("DELETE FROM blobs WHERE path = ?");
      const delText = this.db.prepare("DELETE FROM mem_text WHERE path = ?");
      const delMeta = this.db.prepare("DELETE FROM mem_meta WHERE path = ?");
      const delEmb = this.db.prepare("DELETE FROM mem_embeddings WHERE path = ?");
      const delLog = this.db.prepare("DELETE FROM recall_log WHERE path = ?");
      for (const p of dead) (this._delDirectDoc(p), delDocScope.run(p), delBlob.run(p), delText.run(p), delMeta.run(p), delEmb.run(p), delLog.run(p));
      return dead.length;
    });
    return tx();
  }

  /**
   * Append recall hits to the audit log (slice 7, §3.2) — the genuine access log §4's base-level tier
   * will later score. v1 records, does not rank. One row per hit. `action` tags the signal type:
   * 'recall' = ranked retrieval (real demand); 'fetch' = a get(id) body read (tagged weak signal —
   * excluded from demand reads, see the schema comment).
   * @param {{ path: string, kind: string, chunk?: ChunkRef | null }[]} hits
   * @param {number} ts  epoch ms
   * @param {string} [action='recall']
   */
  logRecall(hits, ts, action = "recall") {
    if (!hits.length) return;
    const ins = this.db.prepare("INSERT INTO recall_log(path, kind, symbol, action, ts) VALUES (@path, @kind, @symbol, @action, @ts)");
    const tx = this.db.transaction(() => {
      for (const h of hits) ins.run({ path: h.path, kind: h.kind, symbol: h.chunk?.symbol ?? null, action, ts });
    });
    tx();
  }

  /**
   * @returns {number} total stored items — indexed FILES + written memory (both FTS tables). An indexed md
   *   file is several `docs` rows (one per heading section) but still ONE file, so file rows count distinct
   *   paths; direct rows (written docs/blobs) are one row each.
   */
  count() {
    return (
      /** @type {{ n: number }} */ (this.db.prepare("SELECT count(DISTINCT path) AS n FROM (SELECT path FROM docs WHERE source = 'file' UNION ALL SELECT path FROM doc_fts WHERE source = 'file')").get()).n +
      /** @type {{ n: number }} */ (this.db.prepare("SELECT count(*) AS n FROM doc_fts WHERE source = 'direct'").get()).n +
      /** @type {{ n: number }} */ (this.db.prepare("SELECT count(*) AS n FROM mem").get()).n
    );
  }

  /**
   * Count `fact`/`episode` rows for a tenant (multis M4 O1) — owner-fenced with the EXACT predicate
   * {@link recentMemoryMem}/`search` use (`mem_scope.owner`, session-aware), so it counts only what the
   * tenant can see (its own ∪ shared). A cheap `count(*)`; no per-row expiry on this axis.
   * @param {{ kinds: string[], memOwner?: string|null, memSeeAll?: boolean }} filter  `kinds` ⊆ {fact, episode}
   * @returns {number}
   */
  countMem({ kinds, memOwner, memSeeAll }) {
    const f = this._memFilter({ memOwner, memSeeAll });
    const kindPh = kinds.map((_, i) => `:k${i}`).join(",");
    const kindParams = Object.fromEntries(kinds.map((k, i) => [`k${i}`, k]));
    return /** @type {{ n: number }} */ (
      this.db
        .prepare(
          "SELECT count(*) AS n FROM mem m LEFT JOIN mem_scope s ON s.path = m.path " +
            `WHERE m.kind IN (${kindPh}) ` +
            "AND (:memSeeAll = 1 OR s.owner IS NULL OR (:memOwner IS NOT NULL AND s.owner = :memOwner)) " +
            "AND (:sid IS NULL OR s.session IS NULL OR s.session = :sid)"
        )
        .get({ ...kindParams, memSeeAll: f.memSeeAll, memOwner: f.memOwner, sid: this.session })
    ).n;
  }

  /**
   * Count direct `doc` rows for a scope (multis M4 O1) — scope-fenced + expiry-aware with the EXACT
   * predicate {@link recentMemory}/`search` use for docs (`doc_scope.scope`, R5 expiry), so an expired
   * upload or another tenant's doc is never counted. `code`/file rows are out of scope (this is the
   * direct-`doc` axis only). A cheap `count(*)`.
   * @param {{ scope?: string|null, seeAll?: boolean, now?: number|null }} filter  same shape as `search`'s
   * @returns {number}
   */
  countDoc({ scope = null, seeAll, now = null }) {
    const sa = (seeAll ?? scope == null) ? 1 : 0;
    return /** @type {{ n: number }} */ (
      this.db
        .prepare(
          "SELECT count(*) AS n FROM doc_fts LEFT JOIN doc_scope ds ON ds.path = doc_fts.path " +
            "WHERE doc_fts.source = 'direct' AND doc_fts.kind = 'doc' " +
            "AND (:seeAll = 1 OR ds.scope IS NULL OR (:scope IS NOT NULL AND ds.scope = :scope)) " +
            "AND (:now IS NULL OR ds.expires_at IS NULL OR ds.expires_at > :now)"
        )
        .get({ scope, seeAll: sa, now })
    ).n;
  }

  /** @returns {number} number of symbol/section chunks across all files */
  nodeCount() {
    return /** @type {{ n: number }} */ (this.db.prepare("SELECT count(*) AS n FROM nodes").get()).n;
  }

  /**
   * How many times `path` has been recalled (slice 7 audit log, §3.2). Feeds HITL review: an
   * agent-asserted fact whose count crosses the review threshold is a promotion candidate.
   * Counts `action='recall'` rows only — a fetch is not demand (the fetch-toll, slice 9).
   * @param {string} path
   * @returns {number}
   */
  recallCount(path) {
    return /** @type {{ n: number }} */ (
      this.db.prepare("SELECT count(*) AS n FROM recall_log WHERE path = ? AND action = 'recall'").get(path)
    ).n;
  }

  /**
   * HITL review candidates (§3.2): agent-asserted facts whose recall-hit count has crossed
   * `threshold` — the set a human is asked to validate (→ re-`remember` as `by:'human'`) or
   * invalidate (→ `forget`). A plain query over provenance + the recall log. Acting on a candidate
   * removes it from the set (promotion flips provenance off `'agent'`; forget deletes the row), so no
   * separate "reviewed" flag is needed. The count gates REVIEW, not ranking — not a feedback loop.
   *
   * Tenant-fenced (multis M4): the same per-call owner fence as recall (`filter.memOwner`/`memSeeAll`,
   * defaulting to the instance owner) so one shared instance's review queue never mixes tenants — a
   * customer's facts can't surface in another customer's (or the owner's) review set.
   * @param {number} [threshold=5]
   * @param {{ memOwner?: string|null, memSeeAll?: boolean }} [filter]  per-call owner fence (multis M4)
   * @returns {{ path: string, hits: number }[]}
   */
  reviewCandidates(threshold = 5, filter = {}) {
    // facts live in the stemmed `mem` table (§5.1); all mem rows are direct-written by construction.
    // recall rows only: fetches must not push a fact toward review (the fetch-toll, slice 9).
    const { memSeeAll, memOwner } = this._memFilter(filter);
    return /** @type {{ path: string, hits: number }[]} */ (
      this.db
        .prepare(
          "SELECT m.path AS path, count(r.id) AS hits FROM mem m JOIN recall_log r ON r.path = m.path " +
            "LEFT JOIN mem_scope s ON s.path = m.path " +
            "WHERE m.kind = 'fact' AND m.provenance = 'agent' AND r.action = 'recall' " +
            "AND (:memSeeAll = 1 OR s.owner IS NULL OR (:memOwner IS NOT NULL AND s.owner = :memOwner)) " +
            "AND (:sid IS NULL OR s.session IS NULL OR s.session = :sid) " +
            "GROUP BY m.path HAVING hits >= :threshold ORDER BY hits DESC, m.path"
        )
        .all({ threshold, memSeeAll, memOwner, sid: this.session })
    );
  }

  /**
   * Episode promotion candidates (slice 5b, §14 #4 view #4): agent-written `episode`s with at least `threshold`
   * distinct recall→fetch cycles (an AND, not a sum — the old recall-only count is now only `reviewCandidates`'):
   * a cycle is one 'recall' row q of the path that has a 'fetch' r after it, before the NEXT recall of
   * that path. Each recall counts at most once, however many
   * fetches follow it; a fetch with no prior recall counts nothing. Candidates are those whose `occurred_at` falls in the rolling active window `[since, now]`
   * (older episodes have decayed out of the active set). Mirrors {@link reviewCandidates} exactly —
   * same `recall_log` demand join, `'recall'`-only, same `{ path, hits }` shape — with two deltas:
   * `kind='episode'` (not `'fact'`) and the `occurred_at >= since` window gate. The count gates
   * DISTILLATION, never ranking (promotion changes an episode's downstream kind/trust, never its
   * recall score — §14 #4). Threshold runs higher than facts' review (10 vs 5): episodes are noisier
   * and more numerous.
   *
   * Tenant-fenced (multis M4): same per-call owner fence as {@link reviewCandidates} — one shared
   * instance's promotion queue never mixes tenants' episodes.
   * @param {{ threshold: number, since: number, memOwner?: string|null, memSeeAll?: boolean }} opts
   *   `threshold` = min distinct recall→fetch cycles; `since` = `occurred_at` floor (epoch ms) — the rolling-window
   *   cutoff; `memOwner`/`memSeeAll` = per-call owner fence (defaults to the instance owner).
   * @returns {{ path: string, hits: number }[]}
   */
  promotionCandidates({ threshold, since, memOwner, memSeeAll }) {
    const f = this._memFilter({ memOwner, memSeeAll });
    return /** @type {{ path: string, hits: number }[]} */ (
      this.db
        .prepare(
          // One ordered pass per path: `cyc` = running count of recalls up to and including this row, so every
          // fetch carries the number of the recall it follows (0 = fetch before any recall). A cycle = a
          // distinct `cyc` among fetches with cyc > 0. Order is (ts, id): insertion id breaks same-ms ties, so a
          // body:true recall+fetch logged at one ts pairs recall-then-fetch. Candidates are fenced FIRST so only
          // their rows are windowed.
          "WITH cand AS (SELECT m.path AS path FROM mem m LEFT JOIN mem_scope s ON s.path = m.path " +
            "WHERE m.kind = 'episode' AND m.provenance = 'agent' AND m.occurred_at >= @since " +
            "AND (@memSeeAll = 1 OR s.owner IS NULL OR (@memOwner IS NOT NULL AND s.owner = @memOwner)) " +
            "AND (@sid IS NULL OR s.session IS NULL OR s.session = @sid)), " +
            "ord AS (SELECT l.path AS path, l.action AS action, " +
            "SUM(CASE WHEN l.action = 'recall' THEN 1 ELSE 0 END) OVER (PARTITION BY l.path ORDER BY l.ts, l.id ROWS UNBOUNDED PRECEDING) AS cyc " +
            "FROM recall_log l WHERE l.action IN ('recall', 'fetch') AND l.path IN (SELECT path FROM cand)) " +
            "SELECT path, count(DISTINCT cyc) AS hits FROM ord WHERE action = 'fetch' AND cyc > 0 " +
            "GROUP BY path HAVING hits >= @threshold ORDER BY hits DESC, path"
        )
        .all({ since, threshold, memSeeAll: f.memSeeAll, memOwner: f.memOwner, sid: this.session })
    );
  }

  /**
   * Drop episodes older than `before` (slice 5b ephemerality, §14 #4 view #4) — the agent scratchpad
   * is bounded by a rolling window: an episode that mattered was distilled into a durable `fact`
   * (never pruned), so deleting the raw episode past the window loses nothing earned. Cascades to
   * `mem_text` / embeddings / `recall_log` like {@link forgetMemory}. Called on each episode write
   * (self-bounding — only episode writes grow the set, so that is where it's trimmed; no cron). Only
   * ever touches `kind='episode'` rows. Returns rows removed.
   * @param {number} before  `occurred_at` floor (epoch ms); episodes strictly older are deleted
   * @returns {number}
   */
  pruneStaleEpisodes(before) {
    const tx = this.db.transaction(() => {
      const paths = /** @type {{ path: string }[]} */ (
        this.db.prepare("SELECT path FROM mem WHERE kind = 'episode' AND occurred_at < ?").all(before)
      ).map((r) => r.path);
      if (!paths.length) return 0;
      const removed = this.db.prepare("DELETE FROM mem WHERE kind = 'episode' AND occurred_at < ?").run(before).changes;
      const delText = this.db.prepare("DELETE FROM mem_text WHERE path = ?");
      const delMeta = this.db.prepare("DELETE FROM mem_meta WHERE path = ?");
      const delScope = this.db.prepare("DELETE FROM mem_scope WHERE path = ?");
      const delEmb = this.db.prepare("DELETE FROM mem_embeddings WHERE path = ?");
      const delLog = this.db.prepare("DELETE FROM recall_log WHERE path = ?");
      for (const p of paths) (delText.run(p), delMeta.run(p), delScope.run(p), delEmb.run(p), delLog.run(p));
      return removed;
    });
    return tx();
  }

  /**
   * "What was I working on" (slice 5a, §14 #4 view #3): the chunks litectx witnessed edited most
   * recently, newest first, within `[since, now]`. Grouped per chunk (path + symbol): `lastEditedAt`
   * is the most recent edit, `edits` the number of distinct index passes (sessions) that changed it.
   * `edits` counts DISTINCT timestamps, not rows: a file's anonymous chunks (null symbol) collapse to
   * one per-file row, and counting passes — not chunks — keeps that row's count honest (one busy pass
   * = 1, not "however many nameless chunks moved"). Pure recency order (`edits` only breaks ties) — NO
   * activation, NO recall coupling: reads `chunk_edits`, never the ranking path (edit→recall re-rank
   * ships at zero, §14 #4).
   * @param {{ since: number, limit: number }} opts  `since` epoch ms (window floor); `limit` row cap
   * @returns {{ id: string, symbol: string|null, kind: string, lastEditedAt: number, edits: number }[]}
   */
  recentActivity({ since, limit }) {
    return /** @type {{ id: string, symbol: string|null, kind: string, lastEditedAt: number, edits: number }[]} */ (
      this.db
        .prepare(
          "SELECT path AS id, symbol, kind, max(ts) AS lastEditedAt, count(DISTINCT ts) AS edits FROM chunk_edits " +
            "WHERE ts >= ? GROUP BY path, symbol ORDER BY lastEditedAt DESC, edits DESC, path LIMIT ?"
        )
        .all(since, limit)
    );
  }

  /**
   * Recent direct `doc` rows, newest first (multis M3 — recall's empty-FTS-match recency sibling). The
   * "no query, just the latest uploads for this scope" view: it returns direct docs (incl. blobs by
   * filename) ordered by write recency (`doc_scope.created_at` DESC), NOT by BM25. Scope-fenced + expiry-
   * aware with the EXACT predicate `search()` uses for docs (same `doc_scope` LEFT JOIN), so it can never
   * surface another tenant's upload or an expired row. `code`/file rows (`source='file'`) and
   * `fact`/`episode` (the mem table / owner-session axis) are out of scope by construction.
   *
   * A direct doc written before the `created_at` column existed has no value to sort on (NULL) and sorts
   * last under DESC — still returned, just undated. `path` (the id) feeds {@link getItem}.
   * @param {{ scope?: string|null, seeAll?: boolean, now?: number|null, limit: number }} filter
   *   resolved R2 scope + R5 expiry (same shape as `search`'s filter). `seeAll` defaults to "`scope == null`".
   * @returns {{ path: string, kind: string, format: string, createdAt: number|null }[]}
   */
  recentMemory({ scope = null, seeAll, now = null, limit }) {
    const sa = (seeAll ?? scope == null) ? 1 : 0;
    return /** @type {{ path: string, kind: string, format: string, createdAt: number|null }[]} */ (
      this.db
        .prepare(
          "SELECT doc_fts.path AS path, doc_fts.kind AS kind, doc_fts.format AS format, ds.created_at AS createdAt " +
            "FROM doc_fts LEFT JOIN doc_scope ds ON ds.path = doc_fts.path " +
            "WHERE doc_fts.source = 'direct' AND doc_fts.kind = 'doc' " +
            // same tri-state fence as search() (seeAll=0 + scope NULL = global-only, i.e. GLOBAL) …
            "AND (:seeAll = 1 OR ds.scope IS NULL OR (:scope IS NOT NULL AND ds.scope = :scope)) " +
            // … and the same live-expiry exclusion (R5).
            "AND (:now IS NULL OR ds.expires_at IS NULL OR ds.expires_at > :now) " +
            "ORDER BY ds.created_at DESC, doc_fts.path LIMIT :limit"
        )
        .all({ scope, seeAll: sa, now, limit })
    );
  }

  /**
   * Recent `fact`/`episode` rows for a tenant, newest first (multis M4 R3) — the MEMORY-axis sibling of
   * {@link recentMemory} (the doc-axis recency view). The "no query, just my latest memory for this
   * tenant" read: `/memory` listing durable facts, or the conversation window pulling recent episodes —
   * neither of which `recall` (needs query terms) can answer. Owner-fenced with the EXACT predicate the
   * memory-axis `search()`/`knnCandidates` use (`mem_scope.owner` via {@link _memFilter}: tenant ∪ shared,
   * session-aware), so it can never surface another tenant's memory. Ordered by **`occurred_at` for
   * episodes, `created_at` for facts** (`COALESCE(m.occurred_at, s.created_at)`): an episode's semantic
   * time (possibly backdated) wins where present, else the write time — the spec's ordering.
   *
   * No expiry predicate: the memory axis carries no per-row TTL (unlike the doc axis's `expires_at`);
   * episode staleness is handled upstream by the rolling-window {@link pruneStaleEpisodes} (`episodeWindowDays`,
   * default 30 — pruned rows are deleted, so absent here by construction). A row written before `created_at` existed sorts last (NULL).
   * Logs NO recall — recency is not query-demand (mirrors the doc-axis verb). `path` (the id) feeds
   * {@link getItem}; the facade attaches verbatim body + opaque meta (where the caller parks `role`, etc).
   * @param {{ kinds: string[], memOwner?: string|null, memSeeAll?: boolean, limit: number }} filter
   *   `kinds` ⊆ {fact, episode} (validated by the facade); owner fence same shape as `search`'s.
   * @returns {{ path: string, kind: string, format: string, occurredAt: number|null, createdAt: number|null }[]}
   */
  recentMemoryMem({ kinds, memOwner, memSeeAll, limit }) {
    const f = this._memFilter({ memOwner, memSeeAll });
    const kindPh = kinds.map((_, i) => `:k${i}`).join(",");
    const kindParams = Object.fromEntries(kinds.map((k, i) => [`k${i}`, k]));
    return /** @type {{ path: string, kind: string, format: string, occurredAt: number|null, createdAt: number|null }[]} */ (
      this.db
        .prepare(
          "SELECT m.path AS path, m.kind AS kind, m.format AS format, m.occurred_at AS occurredAt, s.created_at AS createdAt " +
            "FROM mem m LEFT JOIN mem_scope s ON s.path = m.path " +
            `WHERE m.kind IN (${kindPh}) ` +
            // identical owner/session fence to search()/knnCandidates — KNN can't bypass it, nor can this.
            "AND (:memSeeAll = 1 OR s.owner IS NULL OR (:memOwner IS NOT NULL AND s.owner = :memOwner)) " +
            "AND (:sid IS NULL OR s.session IS NULL OR s.session = :sid) " +
            // episodes by occurred_at (semantic, may be backdated), facts by created_at (write time).
            "ORDER BY COALESCE(m.occurred_at, s.created_at) DESC, m.path LIMIT :limit"
        )
        .all({ ...kindParams, memSeeAll: f.memSeeAll, memOwner: f.memOwner, sid: this.session, limit })
    );
  }

  /**
   * Exhaustive, scope-fenced, `rowid`-ordered page of ONE memory kind (bareagent RLM `scan` — enumerate).
   * The structural opposite of {@link search}/{@link knnCandidates}: no query, no rank, no embedder — an
   * ordered table read. Same owner/session fence as every other mem read (via {@link _memFilter}), so a
   * scoped instance still sees only its own ∪ shared, never another tenant's rows. Order by `rowid`
   * (insertion order, the same stable key `nodesForPath` uses) is identical across calls on an unchanged
   * store, so a consumer's multi-pass union over `offset` is gapless + dup-free. Pairs with
   * {@link countMem} for the kind's scoped `total` (so a walk can stop exactly at the last page).
   * @param {{ kind: string, memOwner?: string|null, memSeeAll?: boolean, offset: number, limit: number }} o
   *   `kind` ∈ {fact, episode}; `memOwner`/`memSeeAll` the resolved fence; `offset`/`limit` the page window
   * @returns {{ path: string, kind: string, format: string, occurredAt: number|null }[]}
   */
  enumerateMem({ kind, memOwner, memSeeAll, offset, limit }) {
    const f = this._memFilter({ memOwner, memSeeAll });
    return /** @type {{ path: string, kind: string, format: string, occurredAt: number|null }[]} */ (
      this.db
        .prepare(
          "SELECT m.path AS path, m.kind AS kind, m.format AS format, m.occurred_at AS occurredAt " +
            "FROM mem m LEFT JOIN mem_scope s ON s.path = m.path " +
            "WHERE m.kind = :kind " +
            // identical owner/session fence to search()/knnCandidates/recentMemoryMem — enumerate can't
            // bypass it any more than they can (Test 3 scope-isolation locks this).
            "AND (:memSeeAll = 1 OR s.owner IS NULL OR (:memOwner IS NOT NULL AND s.owner = :memOwner)) " +
            "AND (:sid IS NULL OR s.session IS NULL OR s.session = :sid) " +
            // rowid = insertion order → stable base order for the consumer's multi-pass shuffle/union.
            "ORDER BY m.rowid LIMIT :limit OFFSET :offset"
        )
        .all({ kind, memSeeAll: f.memSeeAll, memOwner: f.memOwner, sid: this.session, limit, offset })
    );
  }

  /**
   * One stored item's full record by id — any id (slice 9): a written-memory id or an indexed
   * file's repo-relative path. Written rows carry their raw text (`mem_text`); file rows carry
   * `text: null` here — the caller reads the file from disk (the index is not a file cache).
   * Lookup order: `mem` (facts/episodes) → direct `docs` rows → file rows, so on the pathological
   * collision of a written id with a file path the written row wins (it has no other home; ids are
   * namespaced by convention). A pre-slice-9 written row with no `mem_text` falls back to its
   * stored FTS body — degraded (path tokens folded in) but preserved.
   *
   * A **blob** row (multis M3 R3) returns its original BYTES in `bytes` with `text: null` — the bytes,
   * never the filename, are the deliverable. Everything else returns `bytes: null`. When `now` (epoch
   * ms) is passed, an **expired** direct row (R5) returns `null` — fetch honors expiry exactly like recall.
   *
   * `scope` fences the **direct handle** the same way `recall({scope})` fences discovery, on BOTH
   * per-tenant axes (multis M3 R2 doc + M4 memory): a `doc`/blob fences on `doc_scope.scope`, a
   * `fact`/`episode` on `mem_scope.owner`. When set, a row tagged with a *different* tenant returns `null`
   * (a NULL/global row stays visible to every tenant; a file row has neither sidecar, so it is unaffected).
   * This is what makes "one customer never sees another's" hold for a *known/guessed* id, not only for
   * search — closing the by-id leak on the memory axis too. A bare `getItem(id)` (no scope) is unchanged
   * (the legacy by-id model). `globalOnly` (multis M3 fail-closed) fetches the shared tier ONLY: a row with
   * a non-null tenant (`doc_scope.scope` or `mem_scope.owner`) returns null even though `scope` is null.
   * It is how the facade serves a {@link GLOBAL} `get` — distinct from a bare `getItem(id)` (scope null,
   * globalOnly false), which stays unfenced.
   * @param {string} id
   * @param {number} [now]  epoch ms; when set, a row whose `expires_at <= now` returns null (R5 — doc axis only)
   * @param {string|null} [scope]  when set, a row tagged with a non-null tenant ≠ `scope` returns null (R2 doc / M4 memory)
   * @param {boolean} [globalOnly]  when true, a row tagged with any non-null tenant returns null (GLOBAL-only fetch)
   * @returns {{ path: string, kind: string, format: string, source: string, provenance: string|null, occurred_at: number|null, text: string|null, bytes: Buffer|null, meta: string|null } | null}
   */
  getItem(id, now, scope, globalOnly) {
    // memory axis (W4): a fact/episode's physical key folds in the owner, so resolve the caller's own
    // row first (`owner\x1Fid`); an ownerless caller (GLOBAL/bare) reads the bare `id`. A tenant whose
    // own row is absent falls back to the global (ownerless) row — mirroring recall's owner∪global view
    // — unless `globalOnly` restricts to the shared tier. A direct doc/blob has its OWN key namespace
    // ({@link docKey}, by its `doc_scope` scope: tenant key first, then the shared `\x1Eid`). A bare get stays UNFENCED (the
    // documented legacy by-id model) and also reaches a tenant's row by its public id, shared row first.
    // file/stash rows are never keyed and look up under the raw `id`.
    // a tenant scope names the owner; GLOBAL (globalOnly) is the shared tier (no owner); a bare fetch
    // falls back to the INSTANCE owner — so a single-tenant instance (owner set at construction) finds
    // its own encoded rows, and a global instance (owner null) reads the bare id (byte-identical legacy).
    // This mirrors the recall/recentMemory owner fence, which falls back to the instance owner too.
    const memOwner = typeof scope === "string" ? scope : globalOnly ? null : this.owner;
    const memSel = this.db.prepare("SELECT path, kind, format, 'direct' AS source, provenance, occurred_at, body FROM mem WHERE path = ?");
    // doc axis ({@link docKey}, its own namespace): the caller's tenant key, then the shared (global) doc key;
    // GLOBAL and a bare get have no tenant key (`tk === dk`). File rows (indexed code/md) are keyed by their path.
    const tk = docKey(typeof scope === "string" ? scope : null, id);
    const dk = docKey(null, id);
    /** @typedef {{ path: string, kind: string, format: string, source: string, provenance: string|null, occurred_at: number|null, body: string }} GetRow */
    // an expired tenant row must not mask the live shared row of the same id (R5 — doc axis only), so expiry
    // is part of EVERY doc-axis lookup below, not a post-filter on the winner
    const live = "(@now IS NULL OR ds.expires_at IS NULL OR ds.expires_at > @now)";
    const nowP = now ?? null;
    // precedence: tenant fact → shared fact → ONE doc query (tenant doc key, shared doc key, then — for a bare
    // unfenced get — a tenant's direct row by its PUBLIC id, then indexed file rows). Expiry is part of the WHERE so
    // an expired tenant doc never masks the live shared one.
    const docP = { tk, dk, id, bare: scope == null && !globalOnly ? 1 : 0, now: nowP };
    // direct docs resolve through the sidecar's doc_fts rowid (tenant key, shared key, bare public-id suffix); an indexed md file through its first section row
    const docQ = this.db.prepare(
      "SELECT x.path, x.kind, x.format, x.source, x.provenance, x.occurred_at, x.body FROM (" +
        "SELECT rid, path FROM doc_scope WHERE path IN (@tk, @dk) AND rid IS NOT NULL UNION ALL " +
        "SELECT rid, path FROM doc_scope s2 WHERE @bare = 1 AND rid IS NOT NULL AND instr(s2.path, char(30)) > 0 AND substr(s2.path, instr(s2.path, char(30)) + 1) = @id UNION ALL " +
        "SELECT doc_rowid AS rid, path FROM (SELECT doc_rowid, path FROM doc_sections WHERE path = @id ORDER BY doc_rowid LIMIT 1)" +
        ") c JOIN doc_fts x ON x.rowid = c.rid AND x.path = c.path LEFT JOIN doc_scope ds ON ds.path = x.path " +
        `WHERE ((x.path IN (@tk, @dk) OR (@bare = 1 AND instr(x.path, char(30)) > 0 AND substr(x.path, instr(x.path, char(30)) + 1) = @id)) AND x.source = 'direct' AND ${live}) OR (x.path = @id AND x.source = 'file') ` +
        "ORDER BY (x.path = @tk) DESC, (x.path = @dk) DESC, (x.source = 'direct') DESC, x.path LIMIT 1"
    );
    const row = /** @type {GetRow | undefined} */ (
      memSel.get(memKey(memOwner, id)) ??
        (memOwner != null && !globalOnly ? memSel.get(id) : undefined) ??
        (docQ.get(docP) ?? (this.healDocScopeRid() ? docQ.get(docP) : undefined)) ??
        (/\.md$/i.test(id) && this.fileHash(id) != null ? this.db.prepare("SELECT x.path, x.kind, x.format, x.source, x.provenance, x.occurred_at, x.body FROM doc_fts x WHERE x.path = ? AND x.source = 'file' LIMIT 1").get(id) : undefined) ??
        this._codeRow(id)
    );
    if (!row) {
      // stash fallback (R-C4): a parked payload lives in no FTS table, so the mem/docs lookups miss
      // it — rehydrate it by id from the keyed agent-context store. kind='stash' is the discriminator
      // only; it is absent from KINDS/MEM_KINDS, so recall never reaches it.
      const s = /** @type {{ text: string } | undefined} */ (this.db.prepare("SELECT text FROM stash WHERE path = ?").get(id));
      if (!s) return null;
      return { path: id, kind: "stash", format: "text", source: "direct", provenance: null, occurred_at: null, text: s.text, bytes: null, meta: null };
    }
    // Scope-fenced fetch — kind-routed to the matching sidecar (multis M3 doc axis + M4 memory axis):
    // a fact/episode fences on `mem_scope.owner`, a doc/blob on `doc_scope.scope`. Same tri-state either
    // way — GLOBAL hides any tenant-tagged row; a tenant fetch hides a row tagged with a DIFFERENT
    // non-null tenant; a NULL/global row stays visible to all; a bare fetch (scope null, globalOnly
    // false) is unfenced (the legacy by-id model). Closes the by-id leak so "one customer never sees
    // another's" holds for a known/guessed id, not only for search. Only runs when a caller asks.
    if (now != null || scope != null || globalOnly) {
      if (MEM_KINDS.has(row.kind)) {
        // memory axis (multis M4): no expiry on this axis (episodes prune by occurred_at), so `now` is
        // inert here — only an explicit scope/globalOnly fences. Mirror the doc branch on `owner`.
        if (scope != null || globalOnly) {
          const ms = /** @type {{ owner: string|null } | undefined} */ (
            this.db.prepare("SELECT owner FROM mem_scope WHERE path = ?").get(row.path)
          );
          const owner = ms ? ms.owner : null;
          if (globalOnly) {
            if (owner != null) return null;
          } else if (scope != null && owner != null && owner !== scope) return null;
        }
      } else {
        const ds = /** @type {{ scope: string|null, expires_at: number|null } | undefined} */ (
          this.db.prepare("SELECT scope, expires_at FROM doc_scope WHERE path = ?").get(row.path)
        );
        if (ds) {
          if (now != null && ds.expires_at != null && ds.expires_at <= now) return null;
          // GLOBAL fetch: only the shared tier (any tenant-scoped row is hidden). Tenant fetch: hide a
          // row tagged with a DIFFERENT non-null scope. A bare get (scope null, globalOnly false) is unfenced.
          if (globalOnly) {
            if (ds.scope != null) return null;
          } else if (scope != null && ds.scope != null && ds.scope !== scope) return null;
        }
      }
    }
    return this._itemPayload(row);
  }

  /**
   * One stored item by its exact PHYSICAL key (`path` as a hit carries it: a fact `owner\x1Fid`, a direct doc
   * `scope\x1Eid`, or a file path) — the body-fill read for rows a recall/recentMemory already fenced. Unlike
   * {@link getItem} this does no id resolution and no fencing (the caller's query was the fence), so a doc and a
   * same-id fact each resolve to their OWN row. Same payload shape as getItem; null when the key is unknown.
   * @param {string} key
   * @returns {{ path: string, kind: string, format: string, source: string, provenance: string|null, occurred_at: number|null, text: string|null, bytes: Buffer|null, meta: string|null } | null}
   */
  getItemByKey(key) {
    const row = /** @type {{ path: string, kind: string, format: string, source: string, provenance: string|null, occurred_at: number|null, body: string } | undefined} */ (
      this.db.prepare("SELECT path, kind, format, 'direct' AS source, provenance, occurred_at, body FROM mem WHERE path = ?").get(key) ??
        this._codeRow(key) ??
        (() => {
          const rid = this._docRowid(key);
          return rid == null ? undefined : this.db.prepare("SELECT path, kind, format, source, provenance, occurred_at, body FROM doc_fts WHERE rowid = ? AND path = ?").get(rid, key);
        })()
    );
    return row ? this._itemPayload(row) : null;
  }

  /**
   * The text/bytes/meta half of an item record, shared by {@link getItem} and {@link getItemByKey}: a direct
   * row reads its blob bytes (else raw `mem_text`, else the stored FTS body) and sealed meta by its physical
   * key; a file row carries none (the caller reads disk).
   * @param {{ path: string, kind: string, format: string, source: string, provenance: string|null, occurred_at: number|null, body: string }} row
   * @returns {{ path: string, kind: string, format: string, source: string, provenance: string|null, occurred_at: number|null, text: string|null, bytes: Buffer|null, meta: string|null }}
   */
  _itemPayload(row) {
    let text = null;
    /** @type {Buffer|null} */
    let bytes = null;
    let meta = null;
    if (row.source === "direct") {
      // a blob: bytes are the deliverable, the docs body is only the filename → never return it as text.
      const blob = /** @type {{ bytes: Buffer } | undefined} */ (this.db.prepare("SELECT bytes FROM blobs WHERE path = ?").get(row.path));
      if (blob) bytes = blob.bytes;
      else {
        const raw = /** @type {{ text: string } | undefined} */ (this.db.prepare("SELECT text FROM mem_text WHERE path = ?").get(row.path));
        text = raw ? raw.text : row.body;
      }
      const mrow = /** @type {{ meta: string } | undefined} */ (this.db.prepare("SELECT meta FROM mem_meta WHERE path = ?").get(row.path));
      meta = mrow ? mrow.meta : null;
    }
    return { path: row.path, kind: row.kind, format: row.format, source: row.source, provenance: row.provenance, occurred_at: row.occurred_at, text, bytes, meta };
  }
  /**
   * Chunks for one file, in id order (insertion order).
   * @param {string} path
   * @returns {{ symbol: string|null, node_type: string, start_line: number, end_line: number }[]}
   */
  nodesForPath(path) {
    return /** @type {any} */ (
      this.db.prepare("SELECT symbol, node_type, start_line, end_line FROM nodes WHERE path = ? ORDER BY id").all(path)
    );
  }

  /**
   * The stored body of the chunk at (path, startLine, endLine) — the exact text that was indexed and
   * ranked, powering `recall({ body: true })` for a localized file hit. Reads the index, not the
   * current disk, so it is drift-free and matches what scored. `null` if no such chunk row exists.
   * @param {string} path
   * @param {number} startLine  0-based, inclusive (matches {@link ChunkRef})
   * @param {number} endLine    0-based, inclusive
   * @returns {string | null}
   */
  chunkBodyAt(path, startLine, endLine) {
    const row = /** @type {{ body: string } | undefined} */ (
      this.db.prepare("SELECT body FROM nodes WHERE path = ? AND start_line = ? AND end_line = ? ORDER BY id LIMIT 1").get(path, startLine, endLine)
    );
    return row ? row.body : null;
  }

  /**
   * The joined stored body of a RUN of adjacent whole `doc` (md) chunks that exactly spans
   * `startLine..endLine`: chunks c1..ck (k >= 2), c1.start == startLine, ck.end == endLine, and each
   * next.start == prev.end + 1. md chunks tile a file (no gap, no overlap), so the join of the bodies
   * with "\n" reads as the file's lines. Code chunks nest (a class contains its methods), so a `code`
   * file is never served this way. Any partial edge or gap -> `null`: the range is never widened.
   * @param {string} path
   * @param {number} startLine  0-based, inclusive
   * @param {number} endLine    0-based, inclusive
   * @returns {string | null}
   */
  chunkRunBodyAt(path, startLine, endLine) {
    const rows = /** @type {{ start_line: number, end_line: number, body: string }[]} */ (
      this.db.prepare("SELECT start_line, end_line, body FROM nodes WHERE path = ? AND kind = 'doc' AND start_line >= ? AND end_line <= ? ORDER BY start_line, id").all(path, startLine, endLine)
    );
    if (rows.length < 2 || rows[0].start_line !== startLine) return null;
    for (let i = 1; i < rows.length; i++) if (rows[i].start_line !== rows[i - 1].end_line + 1) return null;
    if (rows[rows.length - 1].end_line !== endLine) return null;
    return rows.map((r) => r.body).join("\n");
  }

  /**
   * The content hash recorded for an indexed file — the arbiter of whether the index still describes
   * what is on disk. `null` if the path was never indexed.
   * @param {string} path
   * @returns {string | null}
   */
  fileHash(path) {
    const row = /** @type {{ content_hash: string } | undefined} */ (
      this.db.prepare("SELECT content_hash FROM file_index WHERE path = ?").get(path)
    );
    return row ? row.content_hash : null;
  }

  /**
   * The index-format stamp STORED IN THIS DB, via SQLite's built-in `PRAGMA user_version` — a free i32
   * in the file header, so this needs no table and no migration. Compare it against `indexStamp()` (the
   * *library's* current stamp, from `indexer.js`) to decide whether this index still describes the
   * litectx that will read it. Named `storedStamp`, not `indexStamp`, precisely so the two can never be
   * mistaken for each other at a call site — they mean opposite things and appear on the same line.
   *
   * `0` on any db that predates the stamp (or was never indexed), which never matches a real stamp and
   * therefore reads as "rebuild me" — exactly right for the pre-stamp indexes already in the wild.
   * @returns {number}
   */
  storedStamp() {
    return Number(this.db.pragma("user_version", { simple: true }));
  }

  /**
   * Has an `index()` pass ever landed here? True when the db carries a stored stamp (a whole-index pass, finished
   * or cut short) OR any file_index row (a `paths`-scoped pass never stamps). Written memory alone is not an index.
   * Reads only: on a store whose file does not exist yet this is false and creates nothing.
   * @returns {boolean}
   */
  isIndexed() {
    return this.storedStamp() !== 0 || this.db.prepare("SELECT 1 FROM file_index LIMIT 1").get() !== undefined;
  }

  /**
   * Record the index-format stamp. Called only after a pass that covered the WHOLE index — a scoped
   * pass cannot vouch for the files it never looked at.
   * @param {number} stamp
   */
  setStoredStamp(stamp) {
    this.db.pragma(`user_version = ${stamp | 0}`); // interpolated: PRAGMA takes no bound params; coerced to i32
  }

  /**
   * Indexed files carrying at least one node whose per-row `stamp` differs from the current library
   * stamp — i.e. chunks written by a DIFFERENT-version writer (an old global CLI, a stale node_modules
   * copy). These must be re-chunked even when their content is byte-identical, because the boundaries,
   * not the bytes, are stale. Complements {@link storedStamp}: that catches a version bump of the
   * repo-local litectx (whole-index rebuild); this catches a foreign writer poisoning a subset.
   * @param {number} stamp  the current {@link indexStamp}
   * @returns {string[]}  distinct file paths needing a re-chunk
   */
  staleStampedFiles(stamp) {
    return /** @type {{ path: string }[]} */ (
      this.db.prepare("SELECT DISTINCT path FROM nodes WHERE stamp != ?").all(stamp | 0)
    ).map((r) => r.path);
  }

  /**
   * Indexed files that have NO stored vector — a file indexed while embeddings were off (the library
   * default) has none, and a later embeddings-on pass skips it as "content unchanged", leaving semantic
   * recall silently dead on it. The index() embeddings tier reads these back and backfills them.
   * @returns {string[]}  distinct file paths lacking a `file_embeddings` row
   */
  vectorlessFiles() {
    return /** @type {{ path: string }[]} */ (
      this.db
        // an md file with section rows is embedded per SECTION (see {@link vectorlessSections}) and has no file
        // vector by design — excluded here so it is never re-embedded whole.
        .prepare(
          "SELECT fi.path FROM file_index fi LEFT JOIN file_embeddings fe ON fe.path = fi.path " +
            "WHERE fe.path IS NULL AND fi.path NOT IN (SELECT path FROM doc_sections)"
        )
        .all()
    ).map((r) => r.path);
  }

  /**
   * Indexed-md section rows with no stored vector (indexed while embeddings were off) — the section-level
   * twin of {@link vectorlessFiles}. Carries the section's indexed `body` (the raw heading-section text the
   * normal path embeds), so the backfill needs no re-chunk.
   * @returns {{ rid: number, path: string, body: string }[]}
   */
  vectorlessSections() {
    return /** @type {{ rid: number, path: string, body: string }[]} */ (
      this.db
        .prepare("SELECT sec.doc_rowid AS rid, sec.path AS path, n.body AS body FROM doc_sections sec JOIN nodes n ON n.id = sec.node_id WHERE sec.vec IS NULL ORDER BY sec.doc_rowid")
        .all()
    );
  }

  /**
   * Write section vectors without re-chunking (the embeddings backfill) — one transaction. Each write is
   * CONDITIONAL, in the one UPDATE statement: it lands only if the owning file's indexed `content_hash` is
   * still the hash the vector was computed from. A concurrent re-index that changed the file wins; this
   * (stale) vector is dropped and the section stays vectorless, so the next pass re-embeds it.
   * @param {[number, Float32Array, string][]} pairs  (doc_rowid, vec, hash of the file body it was embedded from)
   * @returns {void}
   */
  putSectionEmbeddings(pairs) {
    if (!pairs.length) return;
    const up = this.db.prepare(
      "UPDATE doc_sections SET dim = @dim, vec = @vec WHERE doc_rowid = @rid " +
        "AND EXISTS (SELECT 1 FROM file_index fi WHERE fi.path = doc_sections.path AND fi.content_hash = @hash)"
    );
    const tx = this.db.transaction(() => {
      for (const [rid, vec, hash] of pairs) up.run({ rid, hash, dim: vec.length, vec: Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength) });
    });
    tx();
  }

  /** @returns {number} number of stored section vectors (tests/introspection) */
  sectionEmbeddingCount() {
    return /** @type {{ n: number }} */ (this.db.prepare("SELECT count(*) AS n FROM doc_sections WHERE vec IS NOT NULL").get()).n;
  }

  /**
   * Write (or replace) file embedding vectors, WITHOUT re-chunking — the bytes and boundaries are already
   * current, only the vector was missing. Used by the embeddings backfill; the normal path writes vectors
   * through {@link applyChanges}. All rows land in ONE transaction (the backfill would otherwise issue N
   * autocommit writes). File vectors only → `file_embeddings`. Each write is CONDITIONAL, in the one
   * statement: it lands only if `file_index.content_hash` is still the hash the vector was computed from
   * (a concurrent re-index of the changed file wins; the stale vector is dropped and the next pass, via
   * {@link vectorlessFiles}, re-embeds it).
   * @param {[string, Float32Array, string][]} pairs  (path, vec, hash of the body it was embedded from) tuples
   * @returns {void}
   */
  putEmbeddings(pairs) {
    if (!pairs.length) return;
    const up = this.db.prepare(
      "INSERT INTO file_embeddings(path, dim, vec) " +
        "SELECT @path, @dim, @vec WHERE EXISTS (SELECT 1 FROM file_index WHERE path = @path AND content_hash = @hash) " +
        "ON CONFLICT(path) DO UPDATE SET dim = excluded.dim, vec = excluded.vec"
    );
    const tx = this.db.transaction(() => {
      for (const [path, vec, hash] of pairs)
        up.run({ path, hash, dim: vec.length, vec: Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength) });
    });
    tx();
  }

  /**
   * Every node defining symbol `name` (over-count: a name defined in N files returns N rows). The
   * def's `body` powers callee/complexity analysis (impact, slice 5); `format` routes the parser.
   * @param {string} name
   * @returns {{ path: string, format: string, node_type: string, start_line: number, end_line: number, body: string }[]}
   */
  symbolDefs(name) {
    return /** @type {any} */ (
      this.db.prepare("SELECT path, format, node_type, start_line, end_line, body FROM nodes WHERE symbol = ? ORDER BY path, start_line").all(name)
    );
  }

  /**
   * The set of all symbol names defined in code anywhere in the index (md headings are not symbols) — used to resolve a call's callee to
   * an intra-repo definition (a callee not in this set is external: stdlib/3rd-party, dropped).
   * @returns {Set<string>}
   */
  allSymbolNames() {
    const rows = /** @type {{ symbol: string }[]} */ (
      this.db.prepare("SELECT DISTINCT symbol FROM nodes WHERE symbol IS NOT NULL AND kind = 'code'").all()
    );
    return new Set(rows.map((r) => r.symbol));
  }

  /**
   * Describe one graph node by id (the substrate accessor). `getNode` returns STRUCTURE; `getItem`/
   * `get` return the body. Kind-agnostic: an indexed file resolves to a file node carrying its chunks
   * (the symbols inside) plus exact per-type edge counts; a written-memory id resolves to a zero-chunk,
   * zero-edge node. Edge counts cover the persisted `import` graph only — call relationships are
   * impact()'s on-demand job and are never persisted as edges. Returns null for an unknown id.
   * @param {string} id  an indexed file's repo-relative path, or a written-memory id
   * @returns {GraphNode | null}
   */
  getNode(id) {
    const chunks = this.nodesForPath(id);
    if (chunks.length) {
      const meta = /** @type {{ kind: string, format: string }} */ (
        this.db.prepare("SELECT kind, format FROM nodes WHERE path = ? LIMIT 1").get(id)
      );
      const git = /** @type {import("./gitsig.js").GitSig | undefined} */ (
        this.db.prepare("SELECT commits, last_commit AS lastCommit FROM git_sig WHERE path = ?").get(id)
      );
      const imports = /** @type {{ c: number }} */ (this.db.prepare("SELECT COUNT(*) c FROM edges WHERE type = 'import' AND src_path = ?").get(id)).c;
      const importedBy = /** @type {{ c: number }} */ (this.db.prepare("SELECT COUNT(*) c FROM edges WHERE type = 'import' AND dst_path = ?").get(id)).c;
      return {
        id, kind: meta.kind, format: meta.format, source: "file", git: git ?? null,
        chunks: chunks.map((c) => ({ symbol: c.symbol, nodeType: c.node_type, startLine: c.start_line, endLine: c.end_line })),
        edges: { imports, importedBy },
      };
    }
    // W4: a fact/episode is keyed by `owner\x1Fid`, so resolve the instance owner's row first, then the
    // bare/global id — mirroring getItem's bare-fetch fallback (a single-tenant instance finds its own
    // rows; a global instance reads the bare id). The returned `id` is the caller's PUBLIC id, unchanged.
    const memSel = this.db.prepare("SELECT kind, format, provenance FROM mem WHERE path = ?");
    const mem = /** @type {{ kind: string, format: string, provenance: string|null } | undefined} */ (
      memSel.get(memKey(this.owner, id)) ?? (this.owner != null ? memSel.get(id) : undefined)
    );
    if (mem) return { id, kind: mem.kind, format: mem.format, source: "direct", provenance: mem.provenance, git: null, chunks: [], edges: { imports: 0, importedBy: 0 } };
    return null;
  }

  /**
   * Walk the persisted edge graph from `id` (the substrate navigator). BFS over edges of `edge` type
   * ('import' is the only persisted type today — `call` relationships are impact()'s on-demand job).
   * `dir` picks direction: "out" = what `id` imports, "in" = what imports `id`, "both" = the
   * neighbourhood. `hops` is the BFS depth, hard-capped at 3 (navigation, not ranking — multi-hop is
   * legitimate; the cap stops a walk returning half the repo, and `truncated` flags when it bit).
   * Deduped, nearest-hop-wins, never includes the seed. `edge` is a generic type so future non-code
   * edges (e.g. `derived_from`) slot in unchanged once a producer emits them.
   * @param {string} id
   * @param {{ edge?: string, dir?: "out"|"in"|"both", hops?: number }} [opts]
   * @returns {{ items: RelatedNode[], truncated: boolean }}
   */
  related(id, opts = {}) {
    const MAX_HOPS = 3;
    const edge = opts.edge ?? "import";
    const dir = opts.dir ?? "both";
    const requested = opts.hops ?? 1;
    const depth = Math.min(requested, MAX_HOPS);
    const outQ = this.db.prepare("SELECT dst_path AS p FROM edges WHERE type = ? AND src_path = ?");
    const inQ = this.db.prepare("SELECT src_path AS p FROM edges WHERE type = ? AND dst_path = ?");
    const metaQ = this.db.prepare("SELECT kind, format FROM nodes WHERE path = ? LIMIT 1");
    const seen = new Set([id]);
    /** @type {RelatedNode[]} */
    const items = [];
    let frontier = [id];
    for (let h = 1; h <= depth; h++) {
      const next = [];
      for (const node of frontier) {
        /** @type {[string, "out"|"in"][]} */
        const neigh = [];
        if (dir === "out" || dir === "both") for (const r of /** @type {{ p: string }[]} */ (outQ.all(edge, node))) neigh.push([r.p, "out"]);
        if (dir === "in" || dir === "both") for (const r of /** @type {{ p: string }[]} */ (inQ.all(edge, node))) neigh.push([r.p, "in"]);
        for (const [p, via] of neigh) {
          if (seen.has(p)) continue;
          seen.add(p);
          const meta = /** @type {{ kind: string, format: string } | undefined} */ (metaQ.get(p));
          items.push({ id: p, kind: meta?.kind ?? null, format: meta?.format ?? null, hops: h, via });
          next.push(p);
        }
      }
      frontier = next;
    }
    return { items, truncated: requested > MAX_HOPS };
  }

  /**
   * Ranked search over the FTS index, scoped to a single kind. Kinds never share a ranking
   * (§5) — the caller runs one `search` per kind and keeps the lists separate, so high-volume
   * prose can never out-rank code. The `kind = ?` filter rides the UNINDEXED `kind` column.
   *
   * Ranking is BM25 plus optional 1-hop import-spreading (`spreadWeight > 0`): the v1 signal
   * model. Each candidate's score is its own normalised BM25 PLUS `spreadWeight ×` the best
   * normalised BM25 among its import-neighbours in the pool — an ADDITIVE boost, so a file that
   * imports/is-imported-by a strong hit is lifted, but a strong hit with weak neighbours is never
   * taxed (the convex blend `(1-w)·own + w·spread` demoted well-ranked files whose neighbours
   * were mediocre; additive holds-or-beats it on every bench repo with fewer regressions). Spreading
   * re-ranks a wider pool than `limit` and is a no-op for kinds without edges (`doc`): order unchanged.
   * `filter` (multis M3 R2/R5) narrows direct doc/blob rows via the `doc_scope` sidecar. It is a
   * **resolved** read filter (the strict-scope policy lives in the facade, not here — see
   * `LiteCtx._resolveReadScope`); this method only executes the three modes it encodes:
   *   - `seeAll: true`  → no scope predicate (every row, incl. all tenants) — the single-tenant /
   *     admin / legacy-`null` default. This is the fail-OPEN mode the facade gates behind strictScope.
   *   - `seeAll: false, scope: null` → the shared/global tier ONLY (`ds.scope IS NULL`) — the GLOBAL view.
   *   - `seeAll: false, scope: "user:42"` → `scope ∪ NULL-global` (own uploads + the global kb, never
   *     another tenant). This is the R2 union.
   * `now` (epoch ms) drops rows whose `expires_at <= now`. All are no-ops on file-indexed rows (no
   * `doc_scope` row → always global/forever) and ignored entirely by `fact`/`episode` (the mem branch,
   * scoped by instance owner/session). `seeAll` defaults to "`scope == null`" so a direct caller passing
   * only `{scope}` (or `{}`) keeps the pre-strict behaviour byte-identical.
   * @param {string} match  an FTS5 MATCH expression
   * @param {string} kind   the memory kind to scope to ("code" | "doc" | ...)
   * @param {number} [limit=10]
   * @param {number} [spreadWeight=0]  0 = pure BM25; ~0.4 = v1 default (set by the caller)
   * For `fact`/`episode` the doc fields above are inert; the per-call owner fence rides
   * `filter.memOwner`/`filter.memSeeAll` instead (multis M4 — see {@link _memFilter}).
   * @param {{ scope?: string|null, seeAll?: boolean, now?: number|null, memOwner?: string|null, memSeeAll?: boolean, pathPrefixes?: string[] }} [filter]  resolved R2 scope + R5 expiry (doc axis) + per-call owner fence (mem axis) + whole-segment path fence (code/doc only)
   * @returns {Hit[]}
   */
  /**
   * Resolve the per-call memory-axis owner fence (multis M4) from a search/ladder `filter`, falling back
   * to this instance's `owner` when the caller passes none — so an instance-owned read (the legacy
   * single-tenant path) is byte-identical. Returns the two bound params the mem predicate uses:
   * `memSeeAll` (1 = every owner; 0 = fenced) and `memOwner` (the reader's owner, or NULL = the shared
   * tier only when not seeing all). The facade encodes the strict-scope policy; this only executes it.
   * @param {{ memOwner?: string|null, memSeeAll?: boolean }} filter
   * @returns {{ memSeeAll: 0|1, memOwner: string|null }}
   */
  _memFilter(filter) {
    const memSeeAll = (filter.memSeeAll ?? this.owner == null) ? 1 : 0;
    const memOwner = filter.memOwner !== undefined ? filter.memOwner : this.owner;
    return { memSeeAll, memOwner };
  }

  /**
   * The ranked pool for the doc kind. The fence/expiry filter must apply BEFORE the LIMIT, but it only needs the row's
   * sidecar — so it is keyed by ROWID (no read of the matching rows' path/kind/format columns, which for a common term is
   * most of the table), and path/kind/format/source are fetched for the winners only. doc_fts holds kind='doc' rows only,
   * so `kind = :kind` is a tautology here.
   * @param {string} match @param {string|null} scope @param {number} seeAll @param {number|null} now @param {number} limit
   * @param {string[]} [prefixes]  whole-segment path prefixes (see {@link pathFence}); empty = no fence
   * @returns {any[]}
   */
  _docPool(match, scope, seeAll, now, limit, prefixes = []) {
    const pf = pathFence("doc_fts.path", prefixes);
    this.healDocScopeRid(); // O(1) probe — the fence below keys on doc_scope.rid; a row with no rid yet would read as global
    const top = /** @type {{ rid: number, score: number }[]} */ (
      this.db
        .prepare(
          "SELECT doc_fts.rowid AS rid, -bm25(doc_fts) AS score FROM doc_fts " +
            "LEFT JOIN doc_scope ds ON ds.rid = doc_fts.rowid " +
            "WHERE doc_fts MATCH :match " +
            "AND (:seeAll = 1 OR ds.scope IS NULL OR (:scope IS NOT NULL AND ds.scope = :scope)) " +
            "AND (:now IS NULL OR ds.expires_at IS NULL OR ds.expires_at > :now) " +
            pf.sql +
            "ORDER BY score DESC LIMIT :limit"
        )
        .all({ match, scope, seeAll, now, limit, ...pf.params })
    );
    if (!top.length) return [];
    const meta = new Map(
      /** @type {{ rid: number, path: string, kind: string, format: string, source: string }[]} */ (
        this.db.prepare(`SELECT rowid AS rid, path, kind, format, source FROM doc_fts WHERE rowid IN (${top.map(() => "?").join(",")})`).all(...top.map((t) => t.rid))
      ).map((m) => [m.rid, m])
    );
    return top.flatMap((t) => {
      const m = meta.get(t.rid);
      return m ? [{ rid: t.rid, path: m.path, kind: m.kind, format: m.format, source: m.source, score: t.score }] : [];
    });
  }

  search(match, kind, limit = 10, spreadWeight = 0, filter = {}) {
    const scope = filter.scope ?? null;
    // seeAll defaults to the legacy meaning of a null scope ("see everything") so any direct caller
    // (tests, the MCP/CLI bins) is byte-identical pre-strict; the facade passes it explicitly.
    const seeAll = (filter.seeAll ?? scope == null) ? 1 : 0;
    const now = filter.now ?? null;
    const pf = pathFence(kind === "doc" ? "doc_fts.path" : "docs.path", filter.pathPrefixes ?? []); // code/doc only — the mem branch below ignores it
    // written-memory kinds route to the stemmed `mem` table (§5.1) — their own ranking domain
    // (kinds never share a ranking, so no BM25 score ever merges across the two tables). No
    // spreading: facts/episodes have no edges. Shape matches `docs` hits (`git` → null).
    if (MEM_KINDS.has(kind)) {
      // scope filter (§4.4): LEFT JOIN the sidecar so an unscoped row (no `mem_scope` row → NULL/NULL)
      // stays visible. The owner fence is now PER-CALL (multis M4): `filter.memOwner`/`filter.memSeeAll`
      // come from a scoped recall (one instance, many tenants), and fall back to the instance owner when
      // absent — so a bare instance-owned read is byte-identical to before. The tri-state mirrors the
      // doc_scope fence exactly: seeAll=1 → every owner; else a row passes if it is global (owner NULL) or
      // matches the reader's owner; a NULL memOwner with seeAll=0 = the shared tier only (GLOBAL). The
      // session dim stays instance-bound (single-dim tenancy). Named params throughout (SQLite forbids `?`).
      const { memSeeAll, memOwner } = this._memFilter(filter);
      const rows = /** @type {Hit[]} */ (
        this.db
          .prepare(
            // No alias on `mem`: fts5's bm25()/MATCH take the real table name, not an alias.
            "SELECT mem.path AS path, mem.kind AS kind, mem.format AS format, -bm25(mem) AS score " +
              "FROM mem LEFT JOIN mem_scope s ON s.path = mem.path " +
              "WHERE mem MATCH :match AND mem.kind = :kind " +
              "AND (:memSeeAll = 1 OR s.owner IS NULL OR (:memOwner IS NOT NULL AND s.owner = :memOwner)) " +
              "AND (:sid IS NULL OR s.session IS NULL OR s.session = :sid) " +
              "ORDER BY score DESC LIMIT :limit"
          )
          .all({ match, kind, memSeeAll, memOwner, sid: this.session, limit })
      );
      return this.attachGit(scaleScores(rows));
    }
    // Pull a pool wider than `limit` so spreading can pull a graph-adjacent file up into the
    // top results. 200 covers the validated bench depth; bounded so the neighbour query's
    // bind-parameter count stays well under SQLite's limit.
    const pool = spreadWeight > 0 ? Math.min(Math.max(limit, 200), 400) : limit;
    // LEFT JOIN doc_scope so file rows (no sidecar row) stay visible (NULL = global/forever). bm25(docs)
    // + `docs MATCH` take the real table name, not an alias — so `docs` is unaliased and doc_scope is `ds`.
    // one FTS table per kind-family: doc rows in `doc_fts`, code rows in `docs` (see SCHEMA) — `T` is one of two
    // constant names, never caller input.
    const T = kind === "doc" ? "doc_fts" : "docs";
    const rows = /** @type {Hit[]} */ (
      kind === "doc" ? this._docPool(match, scope, seeAll, now, pool, filter.pathPrefixes) : this.db
        .prepare(
          `SELECT ${T}.rowid AS rid, ${T}.path AS path, ${T}.kind AS kind, ${T}.format AS format, ${T}.source AS source, -bm25(${T}) AS score ` +
            `FROM ${T} LEFT JOIN doc_scope ds ON ds.path = ${T}.path ` +
            `WHERE ${T} MATCH :match AND ${T}.kind = :kind ` +
            // tri-state fence (multis M3 fail-closed): seeAll=1 → every row; else global rows always,
            // plus the reader's own tenant when a scope is set. seeAll=0 + scope NULL = global-only (GLOBAL).
            "AND (:seeAll = 1 OR ds.scope IS NULL OR (:scope IS NOT NULL AND ds.scope = :scope)) " +
            "AND (:now IS NULL OR ds.expires_at IS NULL OR ds.expires_at > :now) " +
            pf.sql +
            "ORDER BY score DESC LIMIT :limit"
        )
        .all({ match, kind, scope, seeAll, now, limit: pool, ...pf.params })
    );
    // an indexed-md SECTION row names its own chunk up front (attachChunks then leaves it alone); a legacy/whole-file row has none.
    // Looked up for the pool only AFTER the top-N was chosen (not joined per matching row before the sort); doc_sections.doc_rowid
    // references `doc_fts` rowids, so code rows (`docs`) never take this.
    if (kind === "doc" && rows.length) {
      const secs = /** @type {{ rid: number, symbol: string|null, node_type: string, start_line: number, end_line: number }[]} */ (
        this.db
          .prepare(
            "SELECT sec.doc_rowid AS rid, n.symbol AS symbol, n.node_type AS node_type, n.start_line AS start_line, n.end_line AS end_line " +
              `FROM doc_sections sec JOIN nodes n ON n.id = sec.node_id WHERE sec.doc_rowid IN (${rows.map(() => "?").join(",")})`
          )
          .all(...rows.map((r) => r.rid))
      );
      const byRid = new Map(secs.map((x) => [x.rid, x]));
      for (const r of /** @type {any[]} */ (rows)) {
        const x = byRid.get(r.rid);
        if (x) r.chunk = { symbol: x.symbol, nodeType: x.node_type, startLine: x.start_line, endLine: x.end_line };
      }
    }
    if (spreadWeight <= 0 || rows.length < 2) return this.attachGit(scaleScores(rows).slice(0, limit));

    // min–max normalise BM25 across the pool so it composes with the [0,1] spread term.
    const scaled = scaleScores(rows).map((r) => r.score);
    // keyed by ROW id (rid), not path: an md file is several rows, so path keys would collapse them.
    /** @type {Map<number, number>} */
    const norm = new Map(rows.map((r, i) => [Number(r.rid), scaled[i]]));
    // a path's neighbour value = the best of its rows in the pool (adjacency itself stays path-level)
    /** @type {Map<string, number>} */
    const pathNorm = new Map();
    for (const r of rows) pathNorm.set(r.path, Math.max(pathNorm.get(r.path) ?? 0, norm.get(Number(r.rid)) ?? 0));

    // undirected adjacency restricted to the pool — every intra-pool edge has its src in the
    // pool, so filtering on src_path captures them all (one bind set, not two).
    const ph = [...pathNorm.keys()].map(() => "?").join(",");
    // import edges are only ever sourced from code files, so the doc kind has none to look up
    const erows = /** @type {{src_path: string, dst_path: string}[]} */ (
      kind === "doc" ? [] : this.db.prepare(`SELECT src_path, dst_path FROM edges WHERE type = 'import' AND src_path IN (${ph})`).all(...[...pathNorm.keys()])
    );
    /** @type {Map<string, Set<string>>} */
    const adj = new Map();
    const link = (a, b) => {
      const s = adj.get(a);
      if (s) s.add(b);
      else adj.set(a, new Set([b]));
    };
    for (const e of erows) {
      if (!pathNorm.has(e.dst_path)) continue; // neighbour outside the pool — irrelevant to re-rank
      link(e.src_path, e.dst_path);
      link(e.dst_path, e.src_path);
    }

    const w = spreadWeight;
    const blended = rows.map((r) => {
      let spread = 0;
      const ns = adj.get(r.path);
      if (ns) for (const nb of ns) spread = Math.max(spread, pathNorm.get(nb) ?? 0);
      return { ...r, score: (norm.get(Number(r.rid)) ?? 0) + w * spread }; // additive boost, never a tax
    });
    blended.sort((a, b) => b.score - a.score);
    return this.attachGit(blended.slice(0, limit));
  }

  /**
   * Attach the best-matching chunk pointer to each hit, in place (chunk-granular recall). File-level
   * ranking is untouched — the benches gate on hit order and this never reorders; it localizes WHICH
   * function/section inside an already-ranked file carried the query terms (a function pointer beats
   * a file pointer). Scoring is structural, no weights: both sides identifier-split the same way
   * (`splitIdent`, the indexing convention) and score = distinct query terms present in the chunk.
   * The one non-obvious rule: **the winner may not strictly contain another scoring chunk.** Chunks
   * nest (file/preamble ⊃ class ⊃ method ⊃ arrow), so a container's term set is a superset of its
   * children's and would *always* out-count them — a class chunk that wins only by aggregating a
   * method's match is the file-pointer problem again at class scale. A container still wins when the
   * match genuinely lives in container-level code (no scoring descendant). Ties: named beats
   * anonymous, then smaller span, then first-in-file; an anonymous winner (arrow/lambda) is labeled
   * with its nearest named container. Runs only over the final returned hits (≤ n per kind), never
   * the pool. `chunk: null` when nothing localizes: written memory has no nodes rows (the row IS
   * the unit), and a match carried only by path/filename tokens names no chunk.
   * @param {Hit[]} hits
   * @param {string[]} terms  identifier-split query keywords (`keywords(query)`)
   * @returns {Hit[]}
   */
  attachChunks(hits, terms) {
    const sel = this.db.prepare("SELECT symbol, node_type, start_line, end_line, body FROM nodes WHERE path = ? ORDER BY id");
    /** @type {(a: {start_line:number,end_line:number}, b: {start_line:number,end_line:number}) => boolean} */
    const contains = (a, b) =>
      a.start_line <= b.start_line && a.end_line >= b.end_line && a.end_line - a.start_line > b.end_line - b.start_line;
    /** @type {(r: {start_line:number,end_line:number}) => number} */
    const span = (r) => r.end_line - r.start_line;
    // A function VALUE named after its binding (`const f = () => {}`, mostly small locals) ranks as anonymous
    // here: the pointer goes to its declared container, and it keeps its own name only when it has none.
    /** @type {(r: {symbol: string|null, node_type: string, body: string}) => boolean} */
    const declared = (r) =>
      r.symbol != null && r.node_type !== "arrow_function" && r.node_type !== "generator_function" && (r.node_type !== "function_expression" || r.body.includes(`function ${r.symbol}`));
    for (const h of hits) {
      if (h.chunk) continue; // an indexed-md section hit already IS one chunk — keep its own range
      h.chunk = null;
      if (!terms.length) continue;
      const rows = /** @type {{ symbol: string|null, node_type: string, start_line: number, end_line: number, body: string }[]} */ (sel.all(h.path));
      const scored = [];
      for (const r of rows) {
        // same score as counting terms in `new Set(splitIdent(text))`, minus the per-chunk tokenization
        const text = `${r.symbol ?? ""} ${r.body}`;
        let s = 0;
        for (const t of terms) if (hasToken(text, t)) s++;
        if (s > 0) scored.push({ r, s });
      }
      if (!scored.length) continue;
      // disqualify aggregators; if every scoring chunk aggregates (degenerate), keep them all
      const leaf = scored.filter((x) => !scored.some((o) => o !== x && contains(x.r, o.r)));
      const pool = leaf.length ? leaf : scored;
      let best = pool[0];
      for (const x of pool) {
        if (
          x.s > best.s ||
          (x.s === best.s && declared(x.r) && !declared(best.r)) ||
          (x.s === best.s && declared(x.r) === declared(best.r) && span(x.r) < span(best.r))
        )
          best = x;
      }
      // an anonymous winner is labeled with its nearest (smallest) named container
      let c = best.r;
      if (!declared(c)) {
        let named = null;
        for (const o of rows) if (declared(o) && contains(o, c) && (!named || span(o) < span(named))) named = o;
        if (named) c = named;
      }
      h.chunk = { symbol: c.symbol, nodeType: c.node_type, startLine: c.start_line, endLine: c.end_line };
    }
    return hits;
  }

  /**
   * Attach file-level git activity metadata (gitsig) to a result set, in place. One lookup for the
   * whole set; a path with no stored row gets `git: null` (uncommitted / no git). Grounding only —
   * never reorders the hits.
   * @param {Hit[]} hits
   * @returns {Hit[]}
   */
  attachGit(hits) {
    if (!hits.length) return hits;
    const ph = hits.map(() => "?").join(",");
    const rows = /** @type {{ path: string, commits: number, last_commit: number|null }[]} */ (
      this.db.prepare(`SELECT path, commits, last_commit FROM git_sig WHERE path IN (${ph})`).all(...hits.map((h) => h.path))
    );
    const m = new Map(rows.map((r) => [r.path, { commits: r.commits, lastCommit: r.last_commit }]));
    for (const h of hits) h.git = m.get(h.path) ?? null;
    return hits;
  }

  /**
   * Attach written-memory grounding columns to a result set, in place (slice 5c, §15): `provenance`
   * (human/agent VALIDATION status), `use` (recall-demand count — 'recall' rows only, the fetch-toll),
   * and `occurredAt` (episode timestamp). The written-memory analog of {@link attachGit}: metadata the
   * caller reads to DECIDE, never a ranking input. Ranking stays pure relevance — the trust/use
   * tie-break was bench-falsified (it can't safely reorder, and forcing trust/popularity buries fresh
   * or better-matching answers; §14 #4 / §15 5c). Only `mem`-table rows (facts/episodes) match; file
   * and doc-from-disk hits are left untouched (a file is not a claim awaiting validation). One batched
   * query (mem LEFT JOIN recall_log) over the hit paths.
   * @param {Hit[]} hits
   * @returns {Hit[]}
   */
  attachMemMeta(hits) {
    if (!hits.length) return hits;
    const ph = hits.map(() => "?").join(",");
    const rows = /** @type {{ path: string, provenance: string|null, occurred_at: number|null, use: number }[]} */ (
      this.db
        .prepare(
          "SELECT m.path, m.provenance, m.occurred_at, count(r.id) AS use FROM mem m " +
            "LEFT JOIN recall_log r ON r.path = m.path AND r.action = 'recall' " +
            `WHERE m.path IN (${ph}) GROUP BY m.path`
        )
        .all(...hits.map((h) => h.path))
    );
    const meta = new Map(rows.map((r) => [r.path, r]));
    for (const h of hits) {
      const m = meta.get(h.path);
      if (m) (h.provenance = m.provenance), (h.use = m.use), (h.occurredAt = m.occurred_at);
    }
    return hits;
  }

  /**
   * Batched lookup of the sealed opaque `meta` (RT-3 #3) for a set of written-memory paths — the raw
   * JSON strings as stored, for the facade to parse and attach to recall hits / `get`. Returns a Map
   * keyed by path; a path with no metadata is simply absent. Reads the `mem_meta` passthrough table
   * only — never an FTS/ranking surface.
   * @param {string[]} paths
   * @returns {Map<string, string>}
   */
  metaFor(paths) {
    if (!paths.length) return new Map();
    const ph = paths.map(() => "?").join(",");
    const rows = /** @type {{ path: string, meta: string }[]} */ (
      this.db.prepare(`SELECT path, meta FROM mem_meta WHERE path IN (${ph})`).all(...paths)
    );
    return new Map(rows.map((r) => [r.path, r.meta]));
  }

  /** @returns {number} number of import edges (slice 4 — for tests/introspection) */
  edgeCount() {
    return /** @type {{ n: number }} */ (this.db.prepare("SELECT count(*) AS n FROM edges WHERE type = 'import'").get()).n;
  }

  /**
   * Stored embedding vectors for the given paths (slice 6). Reads only the requested rows — at
   * search time that's the BM25-gated pool, never the whole corpus — so cosine stays O(pool).
   * Reconstructs each BLOB into its own Float32Array (copied, so it never aliases SQLite's buffer).
   *
   * **Kind-scoped since the vector-table split:** file vectors live in `file_embeddings`, written-memory
   * vectors in `mem_embeddings`. A single `_rankKind` call ranks ONE kind, so its candidate paths are all
   * one kind. `code` reads only file vectors, `fact`/`episode` only mem vectors — so a global-tier mem key
   * that equals a file path can no longer return the wrong kind's vector. `doc` spans both (file `.md` +
   * written docs). A missing `kind` reads both (legacy/introspection callers).
   * @param {string[]} paths
   * @param {string} [kind]  the recall kind these paths belong to — selects the vector table(s)
   * @returns {Map<string, Float32Array>}
   */
  getEmbeddings(paths, kind) {
    /** @type {Map<string, Float32Array>} */
    const m = new Map();
    if (!paths.length) return m;
    const tables =
      kind == null ? ["file_embeddings", "mem_embeddings"]
      : MEM_KINDS.has(kind) ? ["mem_embeddings"]
      : kind === "doc" ? ["file_embeddings", "mem_embeddings"]
      : ["file_embeddings"];
    for (const t of tables) this._readVecs(t, paths, m);
    return m;
  }

  /**
   * Read `(path, vec)` rows from ONE embeddings table into `m` (keyed by path). `table` is ALWAYS a
   * hardcoded whitelist literal chosen by the callers here (`file_embeddings`/`mem_embeddings`), never
   * caller input, so the `${table}` interpolation is injection-safe.
   * @param {string} table @param {string[]} paths @param {Map<string, Float32Array>} m
   * @returns {void}
   */
  _readVecs(table, paths, m) {
    if (!paths.length) return;
    const ph = paths.map(() => "?").join(",");
    const rows = /** @type {{ path: string, vec: Buffer }[]} */ (
      this.db.prepare(`SELECT path, vec FROM ${table} WHERE path IN (${ph})`).all(...paths)
    );
    for (const r of rows) m.set(r.path, blobToVec(r.vec));
  }

  /**
   * Per-candidate vectors for DOC recall, resolving the file/written-doc table split. `doc` is the one
   * recall kind whose rows live in BOTH vector tables — a file `.md` in `file_embeddings`, a written doc
   * in `mem_embeddings` — and the two CAN share a path (a `remember(kind:'doc')` whose id equals an
   * indexed `.md`). A path-keyed read of both tables (as {@link getEmbeddings} does for a null kind) then
   * lets one table's vector silently overwrite the other's. Here each candidate is routed to the table its
   * OWN `source` names ('file' → file vectors, 'direct' → mem vectors), and vectors are returned
   * POSITIONALLY (aligned to `cands`) so a file-doc and a written-doc that share a path each keep their
   * own vector. A missing vector (or a candidate lacking `source`, which a docs-sourced hit never is)
   * yields `undefined` at that position — `cosine()` treats it as 0.
   * @param {{ path: string, source?: string, rid?: number }[]} cands
   * @returns {(Float32Array | undefined)[]}
   */
  docCandidateVectors(cands) {
    /** @type {Map<string, Float32Array>} */
    const file = new Map();
    /** @type {Map<string, Float32Array>} */
    const mem = new Map();
    // a file hit that is an indexed-md SECTION row (`rid` has a doc_sections row) carries its OWN vector;
    // one with no section row (code, or a legacy whole-file md row) falls back to its path's file vector.
    /** @type {Map<number, Float32Array | null>} */
    const sec = new Map();
    const rids = cands.filter((c) => c.source !== "direct" && c.rid != null).map((c) => Number(c.rid));
    for (let i = 0; i < rids.length; i += 500) {
      const chunk = rids.slice(i, i + 500);
      const rows = /** @type {{ doc_rowid: number, vec: Buffer | null }[]} */ (
        this.db.prepare(`SELECT doc_rowid, vec FROM doc_sections WHERE doc_rowid IN (${chunk.map(() => "?").join(",")})`).all(...chunk)
      );
      for (const r of rows) sec.set(r.doc_rowid, r.vec ? blobToVec(r.vec) : null);
    }
    const needFile = cands.filter((c) => c.source !== "direct" && !(c.rid != null && sec.has(Number(c.rid))));
    this._readVecs("file_embeddings", needFile.map((c) => c.path), file);
    this._readVecs("mem_embeddings", cands.filter((c) => c.source === "direct").map((c) => c.path), mem);
    return cands.map((c) => {
      if (c.source === "direct") return mem.get(c.path);
      if (c.rid != null && sec.has(Number(c.rid))) return sec.get(Number(c.rid)) ?? undefined;
      return file.get(c.path);
    });
  }

  /** @returns {number} number of stored file embeddings (slice 6 — for tests/introspection) */
  embeddingCount() {
    return /** @type {{ n: number }} */ (this.db.prepare("SELECT count(*) AS n FROM file_embeddings").get()).n;
  }

  /**
   * Semantic nominees for written-kind recall — the KNN side of the slice-11 union. Every stored
   * vector for `kind` (mem-table rows that have one) is scored by cosine against the query vector;
   * the top `k` not already in the lexical pool come back as Hit-shaped rows with `score: 0` (they
   * have no lexical score — the caller's fusion ranks them on semantics alone). Written kinds only:
   * non-mem kinds return `[]` (code/doc queries virtually always share an identifier with their
   * answer, and their corpora are where a full scan would start to cost). **No admission
   * threshold by design** — POC-swept (poc/knn-union-poc.mjs): true-paraphrase cosines run low
   * (T=0.25 already halves para MRR), and the k-cap + fusion keep weak nominees down. The one
   * exception is exactly zero: no measured similarity is no evidence, so orthogonal vectors never
   * nominate (real model vectors are dense — this excludes nothing in practice). Linear scan
   * by design: written memory is dozens-to-hundreds at lite scale (`sqlite-vec` is the named
   * escalation if a corpus ever justifies it). Rows written while the tier was off have no vector
   * and simply never nominate.
   * @param {string} kind  the memory kind ("fact" | "episode"); anything else → []
   * @param {Float32Array} qvec  the embedded query
   * @param {number} k  max nominees
   * @param {Set<string>} exclude  paths already in the lexical pool (never nominated twice)
   * @param {{ memOwner?: string|null, memSeeAll?: boolean }} [filter]  per-call owner fence (multis M4),
   *   defaulting to the instance owner — the KNN nominees must obey the SAME tenant fence as the lexical
   *   pool, or cosine could float another tenant's memory past the BM25 gate.
   * @returns {Hit[]}
   */
  knnCandidates(kind, qvec, k, exclude, filter = {}) {
    if (!MEM_KINDS.has(kind)) return [];
    const { memSeeAll, memOwner } = this._memFilter(filter);
    const rows = /** @type {{ path: string, kind: string, format: string, vec: Buffer }[]} */ (
      this.db
        .prepare(
          "SELECT m.path, m.kind, m.format, e.vec FROM mem m JOIN mem_embeddings e ON e.path = m.path " +
            "LEFT JOIN mem_scope s ON s.path = m.path WHERE m.kind = :kind " +
            "AND (:memSeeAll = 1 OR s.owner IS NULL OR (:memOwner IS NOT NULL AND s.owner = :memOwner)) " +
            "AND (:sid IS NULL OR s.session IS NULL OR s.session = :sid)"
        )
        .all({ kind, memSeeAll, memOwner, sid: this.session })
    );
    return rows
      .filter((r) => !exclude.has(r.path))
      .map((r) => ({ r, cos: cosine(qvec, blobToVec(r.vec)) }))
      .filter((c) => c.cos > 0)
      .sort((a, b) => b.cos - a.cos)
      .slice(0, k)
      .map(({ r }) => ({ path: r.path, kind: r.kind, format: r.format, score: 0, keyword: false, git: null }));
  }

  /**
   * Which of these written-memory rows match the FTS expression — the same `mem` table + MATCH string the
   * lexical pool used. For KNN nominees that fell outside the pool's row cap: a row containing the query
   * word must still read `keyword:true`. `paths` are physical keys (as `search`/`knnCandidates` return them).
   * @param {string} match
   * @param {string} kind
   * @param {string[]} paths
   * @returns {Set<string>}
   */
  memMatches(match, kind, paths) {
    if (!paths.length) return new Set();
    const rows = /** @type {{ path: string }[]} */ (
      this.db
        .prepare(`SELECT mem.path AS path FROM mem WHERE mem MATCH ? AND mem.kind = ? AND mem.path IN (${paths.map(() => "?").join(",")})`)
        .all(match, kind, ...paths)
    );
    return new Set(rows.map((r) => r.path));
  }

  close() {
    this.db.close();
  }
}
