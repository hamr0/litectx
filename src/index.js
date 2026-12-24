// litectx public API.
//
// index files into SQLite/FTS5 and rank recall by BM25, at file granularity. The API shape
// is the one later slices grow into — symbol-level chunking, activation, and the impact view
// slot in behind `index()` and `recall()` without changing these signatures.
//
// Slice 1: `index()` is incremental and git-aware — it re-reads only files whose content
// changed and drops files that disappeared (§6).

import { join } from "node:path";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { Store, MEM_KINDS, memId } from "./store.js";
import { collectFiles, DEFAULT_INCLUDE, diffFiles, indexStamp } from "./indexer.js";
import { chunkAndImports } from "./chunker.js";
import { buildResolveCtx, resolveImports } from "./edges.js";
import { collectGitSig } from "./gitsig.js";
import { computeImpact } from "./impact.js";
import { ftsMatch, keywords } from "./tokenize.js";
import { Embedder, cosine } from "./embedder.js";
import { toWriteAction, WriteAudit, WriteDeniedError } from "./writegate.js";
import { observe } from "./contextgraph.js";
import { documentToSegments, classifyDocument, DEFAULT_MAX_SIZE } from "./docparse.js";


// Embeddings tier (slice 6): when on, recall re-ranks a wider BM25-gated pool by semantic cosine.
// POOL is the candidate set the semantic signal can reorder — 400 matches the POC (a true answer
// ranked deep by BM25 can still be lifted). Weight 1.0 is the POC-validated default (held-out repo
// confirmed no overfitting cliff); the bench is NL-only, so it's deliberately not pushed higher.
const SEMANTIC_POOL = 400;
const DEFAULT_EMBED_WEIGHT = 1.0;
const QUERY_CACHE_CAP = 128; // LRU of query→vector so repeated queries skip re-embedding (aurora-borrowed)
// KNN union (slice 11): written kinds (fact/episode) also get up to K semantic NOMINEES — stored
// vectors nearest the query by cosine — unioned into the lexical pool, so a zero-shared-term
// paraphrase can reach a fact at all (the gate alone returns nothing for it). K=8 swept on the
// memory bench (poc/knn-union-poc.mjs): para 0.000→0.574, morph 0.722→0.889, exact holds 1.000;
// an admission threshold only hurt (true-paraphrase cosines run low), so there is none.
const KNN_K = 8;

// Episode promotion ladder (slice 5b, §14 #4 view #4). Episodes are the agent's ephemeral
// scratchpad; they graduate by USE into durable facts. The rolling window an episode stays
// promote-eligible AND retained — older episodes self-prune on the next episode write (anything that
// mattered was already distilled into a fact, which never prunes). 30 days is long enough to
// promote-and-prove and keeps the set bounded with one knob (no count cap). The promote threshold runs
// higher than facts' review (10 vs 5) — episodes are noisier and more numerous. ACTIVE_EPISODE_DAYS is
// now the DEFAULT for the `episodeWindowDays` config knob (retention model 2026-06-27); both consumer
// sites read the resolved `this.episodeWindowDays`, never this const directly.
const ACTIVE_EPISODE_DAYS = 30;
const EPISODE_PROMOTE_THRESHOLD = 10;
const DAY_MS = 86_400_000;

/** Derive a stable base id for an ingested document from its filename. @param {string} [filename] @returns {string} */
function deriveDocId(filename) {
  const base = (filename ?? "document").replace(/\.[^.]+$/, "").trim();
  const slug = base.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  return `doc:${slug || "document"}`;
}

/** Min–max normalise to [0,1] so BM25-spread scores and cosine compose on one scale. @param {number[]} a */
function minmax(a) {
  const lo = Math.min(...a);
  const hi = Math.max(...a);
  return a.map((x) => (hi > lo ? (x - lo) / (hi - lo) : 1));
}

/**
 * Strip the internal `source` field the docs `search` attaches (so `_rankKind` can route a doc candidate
 * to the right vector table — file vs mem). It exists only for that routing and must never surface on a
 * public recall hit, so `_rankKind` drops it on every path before returning.
 * @param {{ path: string, source?: string, rid?: number }[]} hits
 * @returns {void}
 */
function dropSource(hits) {
  for (const h of hits) (delete h.source, delete h.rid); // `rid` (docs row id) is likewise internal
}

// v1 default ranking = BM25 + 1-hop import-spreading (additive boost; see store.search). Weight
// settled on a 4-repo bench (aurora py, gitdone+multis js, aurora-mixed): additive@0.3 is the only
// setting positive on ALL FOUR (worst-case +0.008) with the fewest regressions. It is NOT the
// max-MRR setting on aurora alone — additive@0.7 scores higher there (+0.044) but drives the
// held-out multis repo BELOW baseline (−0.024). The two non-tuning repos (gitdone, multis) both
// peak low and punish high weight, so 0.3 is the robust pick; higher weights overfit aurora.
const SPREAD_WEIGHT = 0.3;

/**
 * The canonical memory-kind vocabulary — the kinds a bare `recall(query)` groups over. `code`
 * (ts/js/py) + `doc` (md) enter via `index()` (files, routed by `indexer.classify`); `fact` +
 * `episode` enter via `remember()` (written directly — slice 7, §3.2). `doc` is the one kind both
 * paths produce. A bare grouped `recall` returns a (possibly empty) list per kind.
 * @type {string[]}
 */
export const KINDS = ["code", "doc", "fact", "episode"];

/**
 * The kinds `remember()` accepts — the WRITE-side vocabulary ({@link KINDS} minus `code`, which
 * enters only via `index()` from files). `remember()` validates against this exact list, so it is the
 * single source of truth for "what can be written directly." Consumers that gate a config *before*
 * calling `remember` (e.g. a schema validator) should bind this instead of re-typing the subset, so
 * they can never drift if the write set widens or narrows.
 * @type {readonly string[]}
 */
export const WRITE_KINDS = ["fact", "episode", "doc"];

/**
 * The shared-tier scope sentinel (multis M3 fail-closed ask). Under `strictScope`, a missing scope
 * THROWS — so reading or writing the global knowledge base needs an explicit, unambiguous opt-in that
 * is never spelled the same as "I forgot." That is `GLOBAL`: pass it as a `scope` (to `recall`/`get`/
 * `ingest`/`remember`) or bind a `ctx.scoped(GLOBAL)` view to act on the global tier deliberately.
 *
 * It is a **read/write sentinel, never a stored value**: on write it maps to "no `doc_scope` row"
 * (`scope IS NULL`, exactly today's global rows); on read it maps to "`ds.scope IS NULL` only." So it
 * needs no migration and leaves the `scope ∪ NULL` union untouched. A unique Symbol so it can never
 * collide with a tenant scope string.
 * @type {symbol}
 */
export const GLOBAL = Symbol("litectx:global");

/** sha256 of a file's text — the same digest {@link diffFiles} records in `file_index.content_hash`. */
const sha256 = (/** @type {string} */ s) => createHash("sha256").update(s).digest("hex");

/**
 * Thrown by `get(path, { startLine, endLine })` when the file changed on disk after it was indexed, so
 * the pointer's line range no longer describes the chunk it was issued for.
 *
 * This is deliberately loud rather than a `null`. A `null` reads as "not there"; the truth is "it IS
 * there, and I can no longer tell you *which* code it is" — and the tempting fallback (slice the lines
 * anyway) returns a *different symbol's body* with no error at all. That is the one outcome worse than
 * an exception, so we refuse. It is also fully recoverable: re-run `index()` (~6ms when nothing moved)
 * and `recall()` for a fresh pointer.
 */
export class StalePointerError extends Error {
  /** @param {string} path  the repo-relative path whose content moved on */
  constructor(path) {
    super(
      `stale pointer: "${path}" changed on disk after it was indexed, so its chunk line range now ` +
        `describes different code. Re-run index() then recall() for a fresh pointer.`,
    );
    this.name = "StalePointerError";
    /** @type {string} */
    this.code = "STALE_POINTER";
    /** @type {string} */
    this.path = path;
  }
}

/**
 * @typedef {Object} LiteCtxConfig
 * @property {string} root                 repo root to index
 * @property {string[]} [include]          file extensions to index (default: ts/js/py/md)
 * @property {string[]} [pathspecs]        optional git pathspecs to scope the index (e.g. ["app/**\/*.js"])
 * @property {boolean} [childRepos]        `root` is a folder of git repos (not a repo itself): index the
 *                                         tracked files of every repo ONE level down, paths prefixed
 *                                         `<repo>/` (e.g. `rwxmap/README.md`). Untracked files and loose
 *                                         files at `root` are never read. A pathspec whose first segment is a
 *                                         repo name scopes to that repo (`rwxmap/src`). Default false.
 * @property {string} [dbPath]             SQLite file path (default: <root>/.litectx/index.db)
 * @property {boolean} [embeddings]        enable the opt-in semantic tier (default false). When on,
 *                                         `index()` embeds each file and `recall()` fuses cosine into
 *                                         the ranking. Requires the optional peer dep `@huggingface/transformers`.
 * @property {number} [embedWeight]        semantic fusion weight (default 1.0); higher = more semantic
 * @property {string} [embedModel]         transformers.js model id (default Xenova/all-MiniLM-L6-v2)
 * @property {{ embed(text: string): Promise<Float32Array> }} [embedder]  inject a custom/stub embedder
 *                                         (advanced/testing); overrides the built-in model loading
 * @property {string} [owner]              scope key (§4.4) — the actor that owns durable `fact`s (and
 *                                         tags `episode`s). Default unset = global/unscoped: recall
 *                                         sees & writes are owner-blind. A multi-tenant / shared-db host
 *                                         sets it (e.g. git email or OS user, resolved host-side) so a
 *                                         shared store isolates per actor; recall then returns own +
 *                                         global (NULL-owner) memory only.
 * @property {boolean} [strictScope]       fail-closed multi-tenant mode for the DOC axis (multis M3 ask).
 *                                         Default false = today's behaviour (a missing/`null` doc `scope`
 *                                         means "see everything" — correct single-tenant, a footgun on a
 *                                         shared store). When true, a missing scope on `recall({kind:'doc'})`,
 *                                         `get`, `ingest`, and `remember({kind:'doc'})` THROWS instead of
 *                                         returning/writing every tenant's rows; the only ways to act are an
 *                                         explicit tenant scope (`scope ∪ global`) or {@link GLOBAL} (the
 *                                         shared tier). Governs the doc/blob axis ONLY — `fact`/`episode`
 *                                         (the `owner`/`session` memory axis) and `code` are untouched.
 * @property {string} [session]            scope key (§4.4) — the run that owns volatile `episode`s.
 *                                         Default unset = durable/unscoped: recall sees all sessions'
 *                                         episodes. A host running concurrent agents sets it so a run's
 *                                         own episodes aren't buried by more-relevant other sessions
 *                                         (gate #1, 2026-06-13). `fact`s ignore it (always cross-session).
 * @property {number} [episodeWindowDays]  the rolling window (in days) an `episode` stays RETAINED and
 *                                         promote-eligible (default {@link ACTIVE_EPISODE_DAYS} = 30). On
 *                                         each episode write, episodes older than this self-prune; the same
 *                                         window floors {@link LiteCtx#promotionCandidates}. One knob bounds
 *                                         the agent scratchpad (no count cap). ⚠ This is NOT a free hygiene
 *                                         dial — it is COUPLED to the promotion ladder: a window shorter than
 *                                         an episode's promote-and-prove time can prune it (and drop it below
 *                                         the promotion floor) BEFORE it reaches the threshold, so it never
 *                                         promotes. Shorten it for data-minimization, lengthen it to retain
 *                                         older episodes longer (the set grows); 30d is the safe default that
 *                                         leaves room to promote-and-prove. Facts are durable and untouched.
 * @property {WriteGateLike} [writeGate]   optional write-gate hook (CE-PRD §10.1) — when set, `remember()`
 *                                         emits a `{type:"memory.write", …}` action and `await`s
 *                                         `writeGate.check(action)` BEFORE persisting; a `deny` outcome
 *                                         throws {@link WriteDeniedError} and the write does not commit
 *                                         (`ask`/`allow` proceed). Duck-typed — bareguard's `Gate` when
 *                                         embedded, any `.check`-shaped object standalone. litectx is not
 *                                         coupled to a gate version. Default unset = no gate (byte-identical
 *                                         to pre-hook writes).
 * @property {WriteAudit} [writeAudit]     optional standalone audit sink (the paper-trail half §10.1) —
 *                                         when set with `writeGate`, each write decision is recorded. A
 *                                         host-supplied `redact` on it scrubs secrets (litectx ships none).
 * @property {boolean} [trace]             when true, the instance is returned wrapped in `observe()` — every
 *                                         CE verb call is recorded into `ctx.trace` (a `ContextGraph`). Off
 *                                         by default = the bare instance, no proxy. See `src/contextgraph.js`.
 */
/** @typedef {import("./writegate.js").WriteGateLike} WriteGateLike */

/**
 * @typedef {Object} Item
 * @property {string} id                 the written-memory id, or the file's repo-relative path
 * @property {string} kind               "code" | "doc" | "fact" | "episode"
 * @property {string} format             "ts" | "tsx" | "js" | "py" | "md" | "text" | ...
 * @property {string} source             "file" (indexed from disk) | "direct" (written via remember)
 * @property {string|null} provenance    "human" | "agent" for written memory; null for indexed files
 * @property {number|null} occurredAt    episode timestamp (epoch ms); null otherwise
 * @property {string|null} text          the full body — written memory verbatim as remembered, files
 *                                       read fresh from disk; null when the file is gone, or for a blob
 *                                       (a byte-exact upload — its payload is in `bytes`, not text)
 * @property {Buffer|null} bytes         a byte-exact upload's original bytes (R3); null for every other
 *                                       kind and for file rows
 * @property {Record<string, unknown>|null} meta  opaque caller metadata (RT-3 #3) as supplied to
 *                                       `remember`, returned verbatim; null for files and for memory
 *                                       with none
 */

/**
 * One row of an {@link LiteCtx#enumerate} page — a pointer record (search-only fields like `score`
 * omitted; this is an unranked table read). Field name is `path` (the public id, decoded via `memId`),
 * uniform with `recall`/`recentMemory`/`get`.
 * @typedef {Object} EnumItem
 * @property {string} path               the written-memory id (public, owner-prefix stripped)
 * @property {string} kind               "fact" | "episode"
 * @property {string} format             the stored format
 * @property {number|null} occurredAt    episode timestamp (epoch ms); null for a fact
 * @property {string} [body]             VERBATIM stored text — present only when `body:true`
 * @property {Record<string, unknown>} [meta]  opaque caller metadata, present only when the row carries it
 */

/**
 * @typedef {Object} IndexResult
 * @property {number} files      total documents in the index after the pass
 * @property {number} added      newly indexed files
 * @property {number} updated    re-indexed files (content changed)
 * @property {number} removed    files dropped (no longer present)
 * @property {number} unchanged  files skipped (mtime or content unchanged)
 * @property {{ repo: string, error: string }[]} skipped  `childRepos` mode only: repos whose `git ls-files`
 *   failed this pass (corrupt index, broken `.git`). Their previously indexed files are KEPT untouched (never
 *   reported `removed`) and the pass does not stamp the index; empty when every repo listed fine.
 * @property {boolean} aborted  `true` when `opts.signal` stopped the pass early (not an error). Before the
 *   index commit nothing was written; after it the keyword index is complete and the vectors written so far are
 *   kept — the next `index()` embeds the rest.
 * @property {number} embedded  vectors written this pass (embeddings tier; `0` when it is off)
 * @property {number} embedPending  files/sections still without a vector when the pass ended (`0` unless
 *   `aborted` or the embedder became unavailable)
 */

/** Files per commit when a cold build commits in batches (see `index()`). Internal, deliberately not a config option. */
const COLD_BATCH_FILES = 500;

/**
 * The store. One instance = one SQLite-backed code+context graph; every verb
 * (recall/impact/get/remember/…) hangs off it. Local-first, single file.
 * @param {LiteCtxConfig} config  requires `root`; `dbPath` defaults to `<root>/.litectx/index.db`.
 * @category core
 * @when You need a litectx store — the entry point for every other primitive.
 * @fails Throws if `config.root` is missing.
 * @example
 * import { LiteCtx } from 'litectx'
 * const ctx = new LiteCtx({ root: process.cwd() })
 * await ctx.index()
 * const hits = await ctx.recall('rate limiter', { kind: 'code' })
 */
export class LiteCtx {
  /** @param {LiteCtxConfig} config */
  constructor(config) {
    if (!config || !config.root) throw new Error("LiteCtx requires a { root } config");
    this.root = config.root;
    this.include = config.include ?? DEFAULT_INCLUDE;
    this.pathspecs = config.pathspecs;
    this.childRepos = config.childRepos ?? false;
    /** Files per commit on a COLD build (internal constant; a test hook, not config). @type {number} */
    this._batchFiles = COLD_BATCH_FILES;
    this.dbPath = config.dbPath ?? join(this.root, ".litectx", "index.db");
    // scope keys (§4.4 Isolate): the actor + run this instance acts as. Default null = unscoped
    // (global / durable) → recall sees everything and writes are unscoped, byte-identical to the
    // pre-scope behavior. A host threads identity in to isolate (owner = actor; session = run).
    this.owner = config.owner ?? null;
    this.session = config.session ?? null;
    // fail-closed DOC-axis scope (multis M3 ask): off = legacy (null scope = see-all); on = a missing
    // doc scope throws on read AND write, so a forgotten scope is a loud error, never a silent tenant leak.
    this.strictScope = config.strictScope ?? false;
    // episode retention window (retention model 2026-06-27) — the default ACTIVE_EPISODE_DAYS demotes from
    // "the value" to "the default for this field". Guarded: a non-positive/non-finite window would prune the
    // whole scratchpad and starve the ladder silently, so reject it loudly rather than corrupt data quietly.
    const ewd = config.episodeWindowDays;
    if (ewd != null && (!Number.isFinite(ewd) || ewd <= 0)) {
      throw new Error(`LiteCtx: episodeWindowDays must be a positive number of days (got ${ewd})`);
    }
    this.episodeWindowDays = ewd ?? ACTIVE_EPISODE_DAYS;
    this.store = new Store(this.dbPath, { owner: this.owner, session: this.session });

    // embeddings tier (slice 6) — off by default. The embedder is lazy: built on first use only when
    // the tier is on (or injected for tests), so the default path never imports the ML dependency.
    this.embeddings = config.embeddings ?? false;
    this.embedWeight = config.embedWeight ?? DEFAULT_EMBED_WEIGHT;
    this.embedModel = config.embedModel;
    /** @type {{ embed(text: string): Promise<Float32Array> } | null} */
    this._embedder = config.embedder ?? null;
    /** @type {Map<string, Float32Array>} LRU query-embedding cache */
    this._qcache = new Map();

    // write-gate (§10.1) — opt-in. When wired, remember() emits a gate-able action and checks it
    // before persisting; default unset = no gate, byte-identical to pre-hook writes.
    /** @type {WriteGateLike | null} */
    this.writeGate = config.writeGate ?? null;
    /** @type {WriteAudit | null} */
    this.writeAudit = config.writeAudit ?? null;

    // contextgraph (opt-in): trace:true returns the instance wrapped in observe(), so every CE verb call
    // is recorded into ctx.trace. Off by default = the bare instance, no proxy, zero overhead.
    if (config.trace) return observe(this);
  }

  /** The embedder for this instance — injected, or lazily constructed when the tier is on. */
  get embedder() {
    if (!this._embedder) this._embedder = new Embedder({ model: this.embedModel });
    return this._embedder;
  }

  /**
   * Embed text, degrading gracefully when the optional model dependency (`@huggingface/transformers`)
   * can't load: disable the tier for this instance, warn once to stderr, and return `null` so
   * callers fall back to BM25. An injected embedder (tests) or a present dep never trips this.
   * @param {string} text @returns {Promise<Float32Array|null>}
   */
  async _embedSafe(text) {
    try {
      return await this.embedder.embed(text);
    } catch (e) {
      if (this.embeddings) {
        this.embeddings = false; // one-shot: subsequent calls skip the tier entirely
        console.error(
          `litectx: embeddings unavailable (${e instanceof Error ? e.message : e}) — falling back to BM25. ` +
            "Run `npm i @huggingface/transformers` to enable semantic recall."
        );
      }
      return null;
    }
  }

  /** Embed a query with a small LRU cache (repeated queries skip the model). @param {string} q */
  async _embedQuery(q) {
    const hit = this._qcache.get(q);
    if (hit) {
      this._qcache.delete(q); // refresh recency
      this._qcache.set(q, hit);
      return hit;
    }
    const v = await this._embedSafe(q);
    if (v === null) return null; // tier unavailable → BM25 path
    this._qcache.set(q, v);
    if (this._qcache.size > QUERY_CACHE_CAP) this._qcache.delete(this._qcache.keys().next().value);
    return v;
  }

  /**
   * Build or incrementally refresh the index over the configured root.
   *
   * By default only files whose content changed are re-read, and files that disappeared are
   * dropped. Pass `force` for a full rebuild, or `paths` (git pathspecs) to scope the pass —
   * a scoped pass never deletes files outside its scope. The two compose: `force` with `paths`
   * re-chunks the scoped files (ignoring their hashes) while leaving the rest of the index
   * untouched — it does NOT wipe the whole index.
   *
   * **Self-healing on upgrade.** An index also goes stale when *litectx itself* changes: the chunker
   * decides where a chunk starts, and mtime/size cannot see that a new chunker would have drawn the
   * boundary somewhere else. So an index is stamped with {@link indexStamp}, and a stamp mismatch
   * forces a full re-chunk exactly as `force` would. Without this an upgraded library keeps serving
   * boundaries its old self wrote — silently, forever. The rebuild clears file-sourced rows only;
   * written memory survives it (§3.2).
   *
   * **Cooperative yielding.** `index()` is `async`, but its work (tree-sitter chunking, SQLite
   * upserts) is synchronous CPU — so on a large or `force` pass it can hold the host event loop for
   * seconds, during which a co-hosted timer/socket cannot fire. Pass `yield: true` to release the
   * loop between per-file parses (via `setImmediate`), so the host breathes. It does NOT parallelise
   * or change the stored index — only *when* the CPU runs — so the result is byte-identical to the
   * default pass; a single file's parse and the one atomic `applyChanges` transaction remain
   * uninterrupted (their duration is the residual floor). Default `false` keeps today's behaviour.
   * A caller needing full isolation should run the instance in its own worker thread instead.
   *
   * **Cancelling.** Pass `signal` (an `AbortSignal`) to stop a long pass. It is checked between files while
   * chunking and between embeds. Aborting before the index commit writes nothing; the commit itself is one
   * atomic transaction and is never cut. Vectors are written file by file AFTER the commit, so an abort (or a
   * crash) during the embeddings phase keeps every vector already written, the keyword index is complete, and
   * the next `index()` embeds only the files still without one. An aborted pass RESOLVES with
   * `aborted: true` (it is a stop, not an error).
   *
   * **Cold builds commit in batches.** When there is no file-indexed data to protect — a first build, or the
   * resumption of a cancelled one — a whole-index pass commits every ~500 files instead of once at the end, so a
   * concurrent reader (another connection, or search served while the pass runs) sees results fill in. A rebuild
   * over an EXISTING index stays one atomic transaction (readers keep the old index until the new one lands), and
   * a `paths`-scoped pass never batches. A batched build is stamped "in progress" until its last batch lands, so
   * cancelling it keeps the committed batches and the next `index()` finishes the remainder incrementally rather
   * than starting over. The finished index is identical to an unbatched one.
   *
   * **Progress.** `onProgress({ done, total })` is called once with `done: 0` and then after each file is
   * chunked (`total` = files this pass will (re)index; a warm pass with nothing changed reports `0` of `0`).
   * It covers the keyword pass, not the embeddings backfill.
   *
   * @param {{ paths?: string[], force?: boolean, yield?: boolean, signal?: AbortSignal, onProgress?: (p: { done: number, total: number }) => void }} [opts]
   * @returns {Promise<IndexResult>}
   * @category index
   * @when Build or refresh the graph from source before recall/impact — call after files change.
   * @fails Throws `RipgrepMissingError` only via later `impact()`, not here; a bad `root` throws at construction.
   * @signature liteCtx.index(opts?: { paths?, force?, yield?, signal?, onProgress? }) => Promise<IndexResult>
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * const { added, updated, unchanged } = await ctx.index()
   * // incremental: only re-chunk two files
   * await ctx.index({ paths: ['src/a.js', 'src/b.js'] })
   */
  async index(opts = {}) {
    /** @type {{ repo: string, error: string }[]} */
    const skipped = [];
    const files = collectFiles(this.root, this.include, opts.paths ?? this.pathspecs, this.childRepos, skipped);
    // force = re-read every FILE from disk. Written memory is not re-derivable from any file and
    // must survive even a force pass (§3.2) — so this clears file-sourced data only, never reset().
    //
    // A stale stamp means every stored chunk boundary may be wrong, and healing that needs a full
    // re-chunk. But `opts.paths` narrows this pass to a SUBSET of the index, and clearing the whole
    // index inside one would delete files outside the caller's scope — the one thing a scoped pass
    // promises never to do. So a per-call scoped pass never triggers the rebuild: instead it re-reads
    // the files it DOES cover (dropping them from `prev`), so a scoped caller still converges file by
    // file, deleting nothing. And it must not stamp — only a pass over the whole index can vouch for
    // the whole index.
    // A skipped child repo is the same shape: its files are absent from this pass's listing but must not be
    // cleared or stamped over, so it narrows the pass exactly like `paths` (without suppressing deletes elsewhere).
    const partial = opts.paths !== undefined || skipped.length > 0;
    const stamp = indexStamp();
    const stored = this.store.storedStamp();
    // -stamp = a cold build by THIS version that was cut short (see the batched commit below): its committed
    // batches are current, so it is neither stale (no rebuild from zero) nor complete (not stamped current).
    const resuming = stored === -stamp;
    const stale = stored !== stamp && !resuming;
    // file-indexed rows that exist BEFORE this pass (independent of the `prev` snapshot, which a clearAll empties)
    const loaded = this.store.loadIndex();
    const existingFiles = loaded.size;
    const rebuild = opts.force === true || (stale && !partial);
    // Whether to physically WIPE the whole file index first. Diverges from `rebuild` on exactly one case —
    // `force` + `paths` (a scoped force pass): that re-chunks the scoped files (rebuild) but must NOT clear
    // the whole index, because deleting rows outside the caller's scope is the one thing a scoped pass
    // promises never to do (see docstring). A whole-index rebuild still clears everything.
    const clearAll = rebuild && !partial;
    // `prev` is emptied ONLY when the whole index is physically wiped (clearAll) — then the old rows really
    // are gone. That destructive clear is DEFERRED into applyChanges' transaction (clearFile below), not run
    // here, so the old complete index stays queryable through the seconds-long chunk loop and a concurrent
    // reader (e.g. the MCP warm-index) never sees an empty index mid-rebuild. A scoped force pass does NOT
    // wipe, so it loads `prev` and invalidates just its in-scope entries below (like the stale-stamp path).
    const prev = clearAll ? new Map() : loaded;
    // A scoped pass that must re-chunk its files — an explicit `force`, or a stale stamp — can't empty
    // `prev` (that would drop out-of-scope files). Invalidate the in-scope entries instead: a sentinel
    // (hash "", mtime/size -1) matches neither `diffFiles`' (mtime, size) fast-skip nor the hash, forcing a
    // real re-read and re-chunk, while `prev.has(path)` stays true so the file counts as `updated` and not
    // falsely as `added`.
    if (partial && (opts.force === true || stale)) {
      for (const p of files) {
        const was = prev.get(p);
        if (was) prev.set(p, { hash: "", mtime: -1, size: -1 });
      }
    }
    const current = new Set(files);
    // a skipped repo's prior entries count as still present: unlisted is not deleted
    const keepPrefixes = skipped.map((k) => `${k.repo}/`);
    const kept = (/** @type {string} */ p) => keepPrefixes.some((x) => p.startsWith(x));
    // per-node stamp heal (version skew): files whose stored chunks were written by a DIFFERENT-version
    // writer (an old global CLI, a stale node_modules copy) carry a per-row stamp that no longer matches.
    // Their boundaries are stale even when their bytes are not, so force a re-chunk via the same
    // invalidation trick. The whole-index `stale` flag above cannot see this — a foreign writer never
    // touches `user_version`. Skipped after a rebuild (which re-chunks every file regardless).
    if (!rebuild) {
      for (const p of this.store.staleStampedFiles(stamp)) {
        if (current.has(p) && prev.has(p)) prev.set(p, { hash: "", mtime: -1, size: -1 });
      }
    }

    const { upserts, touch, unchanged } = diffFiles(this.root, files, prev);
    const deletes = opts.paths ? [] : [...prev.keys()].filter((p) => !current.has(p) && !kept(p));

    // chunk each changed file into symbol/section nodes + collect its import specifiers, in one
    // parse (slice 2 + 4). Chunks are additive substrate; imports become edges below.
    const noop = () => ({ files: this.store.count(), added: 0, updated: 0, removed: 0, unchanged, skipped, aborted: true, embedded: 0, embedPending: 0 });

    // resolve each changed file's imports to intra-repo edges (slice 4). The resolver indexes
    // the FULL current file list (paths only), so a changed file's imports resolve against the
    // whole repo — not just the other files that changed this pass.
    const rctx = buildResolveCtx(files);

    // git activity metadata for the changed files (slice 4) — one `git log` pass, scoped like the
    // index. Grounding shown on hits, never scored (§4.1). Skipped when nothing changed.
    if (upserts.length) {
      // childRepos: read git only for the repos that have a file to write (the rest keep their stored rows)
      const sig = collectGitSig(this.root, opts.paths ?? this.pathspecs, this.childRepos, this.childRepos ? new Set(upserts.map((u) => u.path.split("/")[0] ?? "")) : undefined);
      for (const u of upserts) u.git = sig.get(u.path);
    }

    // Commit shape. DEFAULT = ONE atomic transaction for the whole pass (readers see the old index until the
    // new one lands). The exception is a COLD build — no file-indexed rows to protect (empty file_index, or the
    // resumable "-stamp" state below) and a whole-index pass: there is no old index a reader could be served, only
    // nothing, so the work commits in batches and results fill in as the pass runs. Scoped passes never batch.
    const batched = !partial && (existingFiles === 0 || (resuming && !rebuild));
    const slices = [];
    if (batched) for (let i = 0; i < upserts.length; i += this._batchFiles) slices.push(upserts.slice(i, i + this._batchFiles));
    if (!slices.length) slices.push(upserts); // atomic pass (or a cold pass with nothing to add): exactly one commit
    const total = upserts.length;
    let done = 0;
    opts.onProgress?.({ done, total });
    for (let si = 0; si < slices.length; si++) {
      const slice = slices[si];
      for (const u of slice) {
        if (opts.signal?.aborted) return noop(); // before the commit: nothing more written, what is committed stays whole
        const r = await chunkAndImports(u.path, u.body);
        u.nodes = r.chunks;
        u.imports = r.imports;
        u.edges = resolveImports(u.format, u.path, r.imports ?? [], rctx);
        done++;
        opts.onProgress?.({ done, total });
        // opt-in cooperative yield (LC-3): parsing is the bulk of the sync block (~74% on a force
        // pass), and it's the one place with a per-item boundary to release the loop at. Yields the
        // macrotask queue so a co-hosted timer/socket can fire between files.
        if (opts.yield) await yieldToLoop();
      }
      // embeddings tier (slice 6): vectors are NOT part of the commit. They are written afterwards, file by
      // file, by the backfill (which embeds every indexed file/section still without a vector — exactly this
      // pass's upserts plus any older gap), so an abort or crash mid-embed keeps what was written and the next
      // pass resumes. The keyword index commits first; recall already handles files without vectors.
      if (opts.signal?.aborted) return noop();
      const first = si === 0;
      // a batched build is "in progress" until the LAST batch lands: store the NEGATED stamp (a real stamp is
      // never 0, so -stamp cannot collide with it or with any positive stamp). A cancel/crash then leaves a db
      // that is neither "current" nor "rebuild me from zero": the next pass sees -stamp, keeps the committed
      // batches and finishes them incrementally (mtime/size diff). Any OTHER litectx version sees a mismatch and
      // rebuilds, as ever.
      if (batched && first) this.store.setStoredStamp(-stamp);
      // record per-chunk edits (slice 5a) only on an incremental pass over an existing index — a cold
      // first build, a resumed one, or a whole rebuild mass-inserts every chunk, which is loading, not editing.
      // `prev` is empty exactly when the index was physically wiped (clearAll). deletes/touch/clear ride batch 1.
      this.store.applyChanges(
        { upserts: slice, touch: first ? touch : [], deletes: first ? deletes : [] },
        Date.now(),
        prev.size > 0 && !batched,
        stamp,
        first && clearAll
      );
    }
    if (!partial) this.store.setStoredStamp(stamp); // only a pass over the WHOLE index can vouch for it

    // embeddings backfill: a file indexed while embeddings were OFF (the library default) has no vector,
    // and the diff above skips it as "content unchanged" — so a later embeddings-on pass would leave
    // semantic recall silently dead on it. Embed those now: read + embed only, no re-chunk (bytes and
    // boundaries are current; only the vector was missing). Runs AFTER applyChanges, so it also embeds
    // this pass's own upserts (they commit without vectors). Scoped to the files this pass looked at
    // (all files on a full pass; the scoped set on a partial). Idempotent — a warm index backfills none.
    let aborted = false;
    let embedded = 0;
    let embedPending = 0;
    if (this.embeddings) {
      const bare = this.store.vectorlessFiles().filter((p) => current.has(p));
      const sections = this.store.vectorlessSections().filter((x) => current.has(x.path));
      let todo = bare.length + sections.length;
      // each vector is written the moment it exists (own autocommit), so an abort/crash keeps all of them
      for (const p of bare) {
        if (opts.signal?.aborted) { aborted = true; break; }
        let body;
        try {
          body = readFileSync(join(this.root, p), "utf8");
        } catch {
          todo--;
          continue; // vanished/unreadable since the pass began
        }
        // drift guard: only embed if the disk bytes STILL match what was indexed. If the file changed
        // since this pass's diffFiles snapshot (a concurrent external write), its stored chunk bodies are
        // the OLD content — embedding the new bytes would pair a vector with a mismatched body. Skip it;
        // the next index() catches the hash change as an upsert and re-chunks + re-embeds it consistently.
        const hash = sha256(body);
        if (this.store.fileHash(p) !== hash) {
          todo--;
          continue;
        }
        const v = await this._embedSafe(body);
        if (v === null) break; // tier went unavailable — stop attempting
        this.store.putEmbeddings([[p, v, hash]]);
        embedded++;
      }
      // same backfill for indexed-md SECTION rows (embedded per section, no file vector): embed the stored
      // section body (byte-identical to the normal-path input — chunk text) once the file's disk hash still
      // matches the indexed hash (TOCTOU guard, as above).
      /** @type {Map<string, string | null>} */
      const fresh = new Map();
      for (const sct of sections) {
        if (aborted || opts.signal?.aborted) { aborted = true; break; }
        let hash = fresh.get(sct.path);
        if (hash === undefined) {
          try {
            const h = sha256(readFileSync(join(this.root, sct.path), "utf8"));
            hash = this.store.fileHash(sct.path) === h ? h : null;
          } catch {
            hash = null;
          }
          fresh.set(sct.path, hash);
        }
        if (!hash) {
          todo--;
          continue;
        }
        const v = await this._embedSafe(sct.body);
        if (v === null) break;
        this.store.putSectionEmbeddings([[sct.rid, v, hash]]);
        embedded++;
      }
      embedPending = Math.max(0, todo - embedded);
    }

    const added = upserts.filter((u) => !prev.has(u.path)).length;
    return { files: this.store.count(), added, updated: upserts.length - added, removed: deletes.length, unchanged, skipped, aborted, embedded, embedPending };
  }

  /**
   * Resolve a caller's `scope` arg for a READ (`recall`/`get`) into the store's tri-state filter,
   * applying the strictScope policy (multis M3 fail-closed ask). The whole point: a *missing* scope
   * and a *deliberate* all/global read must not share a spelling.
   * - {@link GLOBAL} → the shared tier only (`{ scope: null, seeAll: false, globalOnly: true }`).
   * - a tenant string → `scope ∪ global` (`{ scope, seeAll: false, globalOnly: false }`).
   * - omitted/`null` → under `strict`, THROW; otherwise the legacy see-all (`{ seeAll: true }`).
   * @param {string | symbol | null | undefined} scope
   * @param {boolean} strict  enforce (throw on a missing scope) — the caller decides per-axis
   * @param {string} op  label for the thrown error
   * @returns {{ scope: string|null, seeAll: boolean, globalOnly: boolean }}
   */
  _resolveReadScope(scope, strict, op) {
    if (scope === GLOBAL) return { scope: null, seeAll: false, globalOnly: true };
    if (scope == null) {
      if (strict) throw new Error(`litectx: ${op} requires an explicit scope under strictScope — pass a tenant scope string or GLOBAL (got none)`);
      return { scope: null, seeAll: true, globalOnly: false };
    }
    if (typeof scope !== "string") throw new Error(`litectx: scope must be a string, GLOBAL, or omitted (got ${typeof scope})`);
    return { scope, seeAll: false, globalOnly: false };
  }

  /**
   * Resolve a caller's `scope` arg for a WRITE (`ingest`/`remember` on the doc axis) into the stored
   * `doc_scope` value, applying strictScope. {@link GLOBAL} and omitted-when-not-strict both map to
   * `null` (the shared tier = no `doc_scope` row); a missing scope under `strict` THROWS — so an
   * accidental publish-to-everyone is impossible, the persistent-leak half of the ask.
   * @param {string | symbol | null | undefined} scope
   * @param {boolean} strict
   * @param {string} op
   * @returns {string | null}
   */
  _resolveWriteScope(scope, strict, op) {
    if (scope === GLOBAL) return null;
    if (scope == null) {
      if (strict) throw new Error(`litectx: ${op} requires an explicit scope under strictScope — pass a tenant scope string or GLOBAL to write the shared tier (got none)`);
      return null;
    }
    if (typeof scope !== "string") throw new Error(`litectx: scope must be a string, GLOBAL, or omitted (got ${typeof scope})`);
    return scope;
  }

  /**
   * Resolve a caller's `scope` arg for a memory-axis READ (`recall`/`reviewCandidates`/
   * `promotionCandidates` over `fact`/`episode`) into the store's owner fence (multis M4). The memory
   * axis historically fenced ONLY by the instance `owner` set at construction; this lets one shared
   * instance fence per tenant by threading the scope through per call (via {@link scoped} or an explicit
   * `scope`). The mapping mirrors the doc-axis `_resolveReadScope` but targets `owner`:
   * - a tenant string → that owner ∪ global (`{ memOwner: scope, memSeeAll: false }`).
   * - {@link GLOBAL} → the shared tier only (`{ memOwner: null, memSeeAll: false }`).
   * - omitted/`null` → under `strictScope`, THROW (fail-closed, the M4 ask); otherwise fall back to the
   *   INSTANCE owner — so a single-tenant instance (owner set at construction, strict off) is unchanged.
   * @param {string | symbol | null | undefined} scope
   * @param {string} op  label for the thrown error
   * @returns {{ memOwner: string|null, memSeeAll: boolean }}
   */
  _resolveMemReadScope(scope, op) {
    if (scope === GLOBAL) return { memOwner: null, memSeeAll: false };
    if (typeof scope === "string") return { memOwner: scope, memSeeAll: false };
    if (scope != null) throw new Error(`litectx: scope must be a string, GLOBAL, or omitted (got ${typeof scope})`);
    if (this.strictScope) throw new Error(`litectx: ${op} requires an explicit scope under strictScope — pass a tenant scope string or GLOBAL (got none)`);
    return { memOwner: this.owner, memSeeAll: this.owner == null };
  }

  /**
   * Resolve a caller's `scope` arg for a memory-axis WRITE (`remember` over `fact`/`episode`) into the
   * stored `mem_scope.owner` (multis M4). {@link GLOBAL} → `null` (the shared tier); a tenant string →
   * that owner; omitted/`null` → under `strictScope` THROW (fail-closed), else the INSTANCE owner
   * (legacy single-tenant). So an accidental un-scoped tenant write is impossible under strict.
   * @param {string | symbol | null | undefined} scope
   * @param {string} op
   * @returns {string | null}
   */
  _resolveMemWriteOwner(scope, op) {
    if (scope === GLOBAL) return null;
    if (typeof scope === "string") return scope;
    if (scope != null) throw new Error(`litectx: scope must be a string, GLOBAL, or omitted (got ${typeof scope})`);
    if (this.strictScope) throw new Error(`litectx: ${op} requires an explicit scope under strictScope — pass a tenant scope string or GLOBAL to write the shared tier (got none)`);
    return this.owner;
  }

  /**
   * A scope-bound view (multis M3 fail-closed ask, layer c) — the doc-axis equivalent of binding
   * `owner`/`session` on the instance. `ctx.scoped('user:42')` returns a handle whose `recall`/`get`/
   * `ingest`/`remember` carry that scope automatically, so "forgot to pass a scope" becomes a
   * non-existent code path (the per-call `scope` is gone, there is nothing to omit). This is the
   * blessed multi-tenant pattern: it works regardless of `strictScope`, but pairs with it (the flag
   * makes the BASE methods safe; the view makes the safe path the only path the caller touches).
   *
   * Pass {@link GLOBAL} for a shared-tier (KB) view. A bad bind (null/omitted/non-string-non-GLOBAL)
   * throws HERE, at creation — a scope-bound view with no scope is the very footgun this closes, so
   * it can never be constructed. The bound scope is fixed: the returned methods ignore any `scope`
   * passed in their opts.
   * @param {string | symbol} scope  a tenant scope string, or {@link GLOBAL} for the shared tier
   * @returns {ScopedView}
   * @category core
   * @when Serve many tenants from one instance — bind a scope once and every verb on the view is fenced to it.
   * @fails Throws at creation on a bad bind (null / omitted / non-string non-GLOBAL) — a scope-less scoped view is impossible.
   * @signature liteCtx.scoped(scope: string | symbol) => ScopedView
   * @example
   * import { LiteCtx, GLOBAL } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * const acme = ctx.scoped('tenant:acme')      // every verb fenced to acme
   * await acme.remember('pref-1', 'prefers dark mode', { kind: 'fact' })
   * const shared = ctx.scoped(GLOBAL)            // shared knowledge-base tier
   */
  scoped(scope) {
    if (scope !== GLOBAL && typeof scope !== "string") {
      throw new Error("litectx: scoped(scope) requires a tenant scope string or GLOBAL (a scope-bound view can't have no scope)");
    }
    return new ScopedView(this, scope);
  }

  /**
   * Ranked recall over the index, scoped by memory `kind`.
   *
   * Kinds never share a ranking, so high-volume prose can't bury code (§5): each kind is
   * FTS-gated and BM25-ranked only against its own kind, in a separate query. Three modes:
   * - **single kind** (`kind: "code"`) → a flat ranked `Hit[]`, default depth `n = 10`.
   * - **multiple kinds** (`kind: ["code", "doc"]`) → results grouped per kind, default `n = 5` each.
   * - **omitted** (`recall(q)`) → grouped over all known {@link KINDS}, default `n = 5` each —
   *   the safe default for a CLI or an agent that didn't state a kind (never a flattened ranking).
   *
   * `n` caps results **per kind**; raise it to dig deeper. There is no hard cap and no
   * pagination — a larger `n` is a larger context, which is the caller's budget to manage.
   *
   * **Async** since slice 6: the embeddings tier embeds the query at call time. With embeddings off
   * (the default) no model is touched — the work is synchronous, just wrapped in a resolved promise.
   *
   * Every hit carries a `chunk` pointer — the best-matching function/section inside the file
   * (chunk-granular recall; `null` for written memory, where the row is the unit). For indexed md
   * each heading section is its own `doc` row, so the pointer is the hit's own section; for code, ranking stays
   * file-level and the pointer localizes without reordering.
   *
   * `log: false` skips the recall audit log. The log is a **demand signal** — anything that isn't
   * real demand (dashboards, CI checks, batch tooling, read-only-db consumers) must not write to it.
   *
   * `body: true` inlines each hit's content as `hit.body` (off by default — recall returns pointers,
   * not payloads). litectx owns this because *where the body lives is kind-dependent*: written memory
   * comes back VERBATIM; a file hit returns its localized chunk's indexed text, or the whole file when
   * nothing localized (an md hit is already one section). Opt in when mounting litectx as a memory store or feeding an assembler. (A blob
   * hit — a byte-exact upload, R3 — has no text body: `body` is null; fetch its bytes with {@link get}.)
   *
   * `scope` (multis M3 R2 / M4) fences BOTH per-upload axes: direct doc/blob rows to `scope ∪ null-global`
   * (a chat sees its uploads + the global KB, never another chat's) AND `fact`/`episode` rows to that
   * tenant's owner ∪ global (multis M4 — one shared instance fences memory per tenant; {@link GLOBAL} =
   * the shared tier only). Unset = unscoped = the instance owner's view (sees everything when the instance
   * is ownerless; under `strictScope`, a memory- or doc-touching recall with no scope THROWS — fail-closed).
   * Code/file rows are repo-global, unaffected. Expired rows (R5 `expiresAt`) are always excluded.
   *
   * `pathPrefixes` restricts `code`/`doc` hits to paths under any of the given folders (whole segments:
   * `"rwx"` matches `rwx/a.js`, never `rwxlite/a.js`; a trailing `/` is stripped). The fence is applied in
   * the candidate query BEFORE the cut, so a folder's hits are ranked among themselves however many other
   * folders match the word. Unset, `[]`, or all-empty = no fence (ranking byte-identical). Ignored for
   * `fact`/`episode` (they have no paths). API-only: not exposed on the CLI or MCP.
   *
   * @overload
   * @param {string} query
   * @param {{ kind: string, n?: number, log?: boolean, body?: boolean, scope?: string | symbol, pathPrefixes?: string[] }} opts
   * @returns {Promise<import("./store.js").Hit[]>}
   */
  /**
   * @overload
   * @param {string} query
   * @param {{ kind?: string[], n?: number, log?: boolean, body?: boolean, scope?: string | symbol, pathPrefixes?: string[] }} [opts]
   * @returns {Promise<Record<string, import("./store.js").Hit[]>>}
   */
  /**
   * @param {string} query
   * @param {{ kind?: string | string[], n?: number, log?: boolean, body?: boolean, scope?: string | symbol, pathPrefixes?: string[] }} [opts]
   * @returns {Promise<import("./store.js").Hit[] | Record<string, import("./store.js").Hit[]>>}
   * @category recall
   * @when Find the most relevant code/docs/memory for a query — ranked search (BM25 + import-spreading, +cosine when embeddings on). The model calls this directly via MCP. `pathPrefixes` (search inside one folder / one repo of a multi-repo index) is API-only, not on MCP/CLI.
   * @fails Never throws on a miss — returns `[]` (or per-kind `{}`); a single stale chunk under `body:true` is nulled, not thrown; throws only under `strictScope` when a doc-kind query omits `scope`.
   * @signature liteCtx.recall(query: string, opts?: { kind?, n?, body?, scope?, pathPrefixes? }) => Promise<Hit[] | Record<kind, Hit[]>>
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * const hits = await ctx.recall('retry backoff', { kind: 'code', n: 5 })
   * // omit kind → grouped by kind: { code: [...], doc: [...], fact: [...] }
   * const grouped = await ctx.recall('rate limit')
   */
  async recall(query, opts = {}) {
    const match = ftsMatch(query);
    // embed the query ONCE up front (cached) when the tier is on; per-kind ranking is then sync.
    const qvec = this.embeddings && match ? await this._embedQuery(query) : null;
    const terms = keywords(query); // for chunk localization — same split the FTS body uses
    // R2 scope + R5 expiry narrowing for direct doc/blob rows (no-op for code/file rows + fact/episode).
    // strictScope is enforced only when the query TOUCHES the doc axis ('doc' = the per-upload-scoped
    // kind); 'code' is repo-global and 'fact'/'episode' scope via owner/session, so a missing scope on
    // those never throws (the memory axis is explicitly untouched — see the ask's non-goals).
    const touchesDoc = typeof opts.kind === "string" ? opts.kind === "doc" : (Array.isArray(opts.kind) ? opts.kind : KINDS).includes("doc");
    const rs = this._resolveReadScope(opts.scope, this.strictScope && touchesDoc, "recall({ kind: 'doc' })");
    // `now` is stamped once so a recall is internally consistent; expired rows are excluded live here.
    /** @type {{ scope: string|null|undefined, seeAll: boolean, now: number, memOwner?: string|null, memSeeAll?: boolean, pathPrefixes?: string[] }} */
    const filter = { scope: rs.scope, seeAll: rs.seeAll, now: Date.now() };
    // path fence (code/doc): trailing "/" stripped, blanks dropped; nothing left = no fence (unset path byte-identical)
    const pathPrefixes = (opts.pathPrefixes ?? []).map((p) => p.replace(/\/+$/, "")).filter(Boolean);
    if (pathPrefixes.length) filter.pathPrefixes = pathPrefixes;
    // memory axis (multis M4): when the query touches fact/episode, resolve the per-call owner fence and
    // ride it on the same `filter`. Computed ONLY when a mem kind is in play — a code/doc-only query
    // never pays it (and never throws under strict on the mem axis). The fence falls back to the instance
    // owner when no scope is passed, so an instance-owned recall is byte-identical.
    const touchesMem = typeof opts.kind === "string" ? MEM_KINDS.has(opts.kind) : (Array.isArray(opts.kind) ? opts.kind : KINDS).some((k) => MEM_KINDS.has(k));
    if (touchesMem) {
      const ms = this._resolveMemReadScope(opts.scope, "recall({ kind: 'fact' | 'episode' })");
      filter.memOwner = ms.memOwner;
      filter.memSeeAll = ms.memSeeAll;
    }
    if (typeof opts.kind === "string") {
      // single kind → one flat ranked list
      const hits = this.store.attachChunks(this._rankKind(match, opts.kind, opts.n ?? 10, qvec, filter), terms);
      if (MEM_KINDS.has(opts.kind)) this.store.attachMemMeta(hits); // slice 5c: surface provenance/use/occurredAt — read, never scored
      this._attachMeta(hits); // RT-3 #3: opaque caller metadata, verbatim (no-op for code/no-meta)
      if (opts.body) this._attachBodies(hits); // RT-3 inline-body — content, not a pointer
      if (opts.log !== false) this._logRecall(hits, opts.body); // audit log (slice 7, §3.2) — recorded, not scored
      for (const h of hits) h.path = memId(h.path); // W4: strip the owner prefix → public id (no-op for code/doc); AFTER logRecall so the demand-join keeps the encoded key
      return hits;
    }
    // grouped: an explicit subset of kinds, or all known kinds when omitted. One FTS query per
    // kind, each ranked against only its own kind — no kind ever competes with another for rank.
    const kinds = Array.isArray(opts.kind) ? opts.kind : KINDS;
    const n = opts.n ?? 5;
    /** @type {Record<string, import("./store.js").Hit[]>} */
    const grouped = {};
    for (const k of kinds) {
      grouped[k] = this.store.attachChunks(this._rankKind(match, k, n, qvec, filter), terms);
      if (MEM_KINDS.has(k)) this.store.attachMemMeta(grouped[k]); // slice 5c: written-memory columns (read, never scored)
      this._attachMeta(grouped[k]); // RT-3 #3: opaque caller metadata, verbatim (no-op for code/no-meta)
      if (opts.body) this._attachBodies(grouped[k]); // RT-3 inline-body — content, not a pointer
    }
    if (opts.log !== false) this._logRecall(Object.values(grouped).flat(), opts.body);
    for (const arr of Object.values(grouped)) for (const h of arr) h.path = memId(h.path); // W4: public id (no-op off the mem axis); AFTER logRecall
    return grouped;
  }

  /**
   * Log a recall's hits ('recall' rows). With `body:true` the caller was handed fact/episode bodies with no
   * `get` — so also log a 'fetch' row (same ts; the promotion ladder's "earlier-or-equal recall" rule counts
   * it) per fact/episode hit returned with a body, so body consumers are not starved of the "fetched" half.
   * For them the signal is "returned with body" — no stronger than a plain recall. Paths are still encoded keys.
   * @param {import("./store.js").Hit[]} hits  @param {boolean} [body]
   */
  _logRecall(hits, body) {
    const ts = Date.now();
    this.store.logRecall(hits, ts);
    if (body) this.store.logRecall(hits.filter((h) => MEM_KINDS.has(h.kind) && h.body != null), ts, "fetch");
  }

  /**
   * The ONE place the index is checked before a stored chunk body is served — shared by
   * `get(path, {startLine, endLine})` and `recall({ body: true })`, so the drift guard cannot be true
   * of one and false of the other.
   *
   * A chunk's line range only means anything against the file the index actually saw. Two ways that
   * breaks, and they are **not** the same thing:
   * - **`drifted`** — the file still exists but its content changed, so the range now spans *different
   *   code*. This is the dangerous one: slicing anyway returns another symbol's body, silently. The
   *   stored body is also now a lie (it would hand an editing caller back its own pre-edit code).
   * - **`missing`** — the file is gone from disk entirely. Nothing can be misread as anything else,
   *   and the stored body is the only record left. Callers legitimately differ on whether they want it,
   *   so this reports the fact rather than deciding: `recall` serves it (its chunk bodies are
   *   deliberately index-truth and survive a deletion), `get` returns `null` (it is disk-truth — a
   *   whole-file `get` of a deleted path already yields `text: null`).
   *
   * @param {string} path  repo-relative
   * @param {number} startLine  0-based, inclusive
   * @param {number} endLine    0-based, inclusive
   * @param {Map<string, { disk: string | null, current: boolean }>} [cache]  per-call file state (read + hash once per path)
   * @returns {{ ok: true, body: string | null } | { ok: false, reason: "missing" | "drifted" }}
   *   `ok` with `body: null` means the file is current but no chunk sits at that range.
   */
  _chunkState(path, startLine, endLine, cache) {
    // `cache` (one recall's body-fill): the file is read + hashed ONCE per path, however many hits land in it
    let f = cache?.get(path);
    if (!f) {
      try {
        const disk = readFileSync(join(this.root, path), "utf8");
        f = { disk, current: this.store.fileHash(path) === sha256(disk) };
      } catch {
        f = { disk: null, current: false }; // gone from disk — stale until the next index() sweeps it
      }
      cache?.set(path, f);
    }
    if (f.disk === null) return { ok: false, reason: "missing" };
    if (!f.current) return { ok: false, reason: "drifted" };
    // no single chunk at that range -> an exact run of adjacent whole md chunks (docs only) is served joined
    return { ok: true, body: this.store.chunkBodyAt(path, startLine, endLine) ?? this.store.chunkRunBodyAt(path, startLine, endLine) };
  }

  /**
   * Fill each hit's `body` with its content (RT-3 inline-body, the opt-in for `recall({ body: true })`).
   * Kind-routed — the reason this is litectx's job, not an adapter's: written memory (`source:'direct'`)
   * returns its VERBATIM stored text (the FTS body is a processed search surface, never the deliverable);
   * an indexed file hit returns its localized chunk's indexed body via {@link LiteCtx#_chunkState}, which
   * verifies the file has not changed since it was indexed — a hit whose file drifted gets `body: null`
   * rather than the pre-edit text (serving that silently is exactly the bug the chunk fetch exists to
   * kill, and it must not survive on this path either). When nothing localized, the whole file is read
   * fresh from disk (matching {@link get}'s freshness). `null` when the file is gone, drifted, or the id
   * is unknown. Mutates in place; bounded disk reads (≤ hits, file-kind only). Note: does NOT log a
   * fetch — body-fill is part of recall, not a `get`, so it never pollutes the demand signal.
   * @param {Omit<import("./store.js").Hit, "score" | "keyword">[]} hits  any hit-like row (recall's `Hit`, or
   *   `recentMemory`'s unranked scoreless row) — reads `path`/`chunk`, writes `body`; `score` unused
   * @returns {Omit<import("./store.js").Hit, "score" | "keyword">[]}
   */
  _attachBodies(hits) {
    const cache = new Map();
    for (const h of hits) {
      if (h.chunk) {
        const st = this._chunkState(h.path, h.chunk.startLine, h.chunk.endLine, cache);
        // drifted → withhold: the stored text is what the file USED to say, and handing it to a caller
        // who just edited that file is the silent pre-edit-code bug. Null the one hit rather than throw
        // — a single stale file must not blow up a whole result set. missing → still serve: these chunk
        // bodies are index-truth by design and survive the file being deleted (nothing to misread).
        h.body = st.ok ? st.body : st.reason === "missing" ? this.store.chunkBodyAt(h.path, h.chunk.startLine, h.chunk.endLine) : null;
        continue;
      }
      const item = this.store.getItemByKey(h.path); // hits carry the PHYSICAL key — a doc and a same-id fact each resolve to their own row
      if (!item) {
        h.body = null;
        continue;
      }
      if (item.source === "direct") {
        h.body = item.text; // verbatim written memory
      } else {
        try {
          h.body = readFileSync(join(this.root, h.path), "utf8"); // whole-file fallback, fresh from disk
        } catch {
          h.body = null; // indexed but gone from disk
        }
      }
    }
    return hits;
  }

  /**
   * Attach parsed opaque `meta` (RT-3 #3) to written-memory hits, in place — the read half of the
   * sealed passthrough. One batched lookup; a hit whose path carries no metadata (every file, and
   * memory written without meta) is left untouched, so this is a no-op on pure-code recall. Parsed
   * here because the facade owns the JSON boundary; the store only ever holds/returns the raw string.
   * @param {Omit<import("./store.js").Hit, "score" | "keyword">[]} hits  any hit-like row (recall's `Hit`, or
   *   `recentMemory`'s unranked scoreless row) — reads `path`, writes `meta`; `score` unused
   * @returns {Omit<import("./store.js").Hit, "score" | "keyword">[]}
   */
  _attachMeta(hits) {
    if (!hits.length) return hits;
    const map = this.store.metaFor(hits.map((h) => h.path));
    for (const h of hits) {
      const raw = map.get(h.path);
      if (raw != null) h.meta = JSON.parse(raw);
    }
    return hits;
  }

  /**
   * Rank one kind. Dual path (BM25 + spreading) when `qvec` is null; tri-hybrid when it's the query
   * vector — a wider BM25-gated pool re-ranked by `norm(dual) + weight·norm(cosine)` (that fused value becomes each hit's `score`), then sliced to
   * `n`. Cosine runs on the pool plus at most {@link KNN_K} nominees, so it stays O(pool), never
   * O(corpus) for files.
   *
   * **Written kinds (slice 11): cosine also NOMINATES, not just re-ranks.** For `fact`/`episode`,
   * up to {@link KNN_K} stored vectors nearest the query are unioned into the pool before fusion —
   * so a zero-shared-term paraphrase ("money back" → a refunds fact) is reachable at all. Nominees
   * enter at the pool's score floor and compete on semantics alone; lexical hits keep their head
   * start. `code`/`doc` stay strictly gate-then-rerank (their queries share identifiers with their
   * answers, and their corpora are where a full scan would cost).
   * @param {string|null} match  FTS expression, or null when the query has no usable terms
   * @param {string} kind
   * @param {number} n
   * @param {Float32Array|null} qvec
   * @param {{ scope?: string|null, seeAll?: boolean, now?: number|null, memOwner?: string|null, memSeeAll?: boolean }} [filter]  R2 scope + R5 expiry (docs/blobs) + per-call owner fence (fact/episode, multis M4)
   * @returns {import("./store.js").Hit[]}
   */
  _rankKind(match, kind, n, qvec, filter = {}) {
    if (!qvec) {
      const hits = match ? this.store.search(match, kind, n, SPREAD_WEIGHT, filter) : []; // dual path — BM25-only, no `cosine` field (a hit has no query vector to compare against)
      dropSource(hits); // `source` is an internal routing field; never surface it
      for (const h of hits) h.keyword = true; // every BM25-only hit came from the FTS index
      return hits;
    }
    const pool = match ? this.store.search(match, kind, Math.max(n, SEMANTIC_POOL), SPREAD_WEIGHT, filter) : [];
    const knn = this.store.knnCandidates(kind, qvec, KNN_K, new Set(pool.map((h) => h.path)), filter);
    // keyword: matched the FTS index (pool, or a nominee the FTS check confirmed), else meaning-only
    for (const h of pool) h.keyword = true;
    // a nominee can still contain the query word (it ranked past the pool's row cap) — ask the same FTS index
    if (match && knn.length) {
      const hit = this.store.memMatches(match, kind, knn.map((h) => h.path));
      for (const h of knn) h.keyword = hit.has(h.path);
    }
    const cand = pool.concat(knn);
    if (!cand.length) return cand;
    // The raw query↔hit cosine — computed ONCE, both surfaced on the hit (Feature A) and fused below.
    // `cosine` here is the UNBLESSED semantic similarity in [-1,1]: separable in aggregate but NOT a
    // per-query threshold (R-S8 — no usable cut), so it is surfaced as a raw signal, never a label; the
    // consumer owns any threshold. 0 for an un-embedded
    // row (a fact written before the tier was on) — `cosine()` guards a missing vector, never throws.
    // `doc` is the one recall kind whose rows span BOTH vector tables — a file `.md` (file_embeddings) and
    // a written doc (mem_embeddings) can even share a path — so route each candidate to the table its own
    // `source` names (positional), or a written-doc vector silently overwrites a file-doc's (and vice versa).
    // Every other kind lives in exactly one table, so a path-keyed map is exact.
    let raw;
    if (kind === "doc") {
      raw = this.store.docCandidateVectors(cand).map((v) => cosine(qvec, v));
    } else {
      const vecs = this.store.getEmbeddings(cand.map((h) => h.path), kind); // kind selects the vector table (file vs mem)
      raw = cand.map((h) => cosine(qvec, vecs.get(h.path)));
    }
    dropSource(cand); // `source` was needed only for the doc vector routing above — never surface it
    // Surface the cosine on the MEMORY axis only (fact/episode — PRD M13). code/doc use the same cosine
    // to re-rank internally (below), but the doctrine gates it there (a code query shares identifiers with
    // its answer, so cosine is a weaker, gated signal), so it is not surfaced as a per-hit score.
    if (MEM_KINDS.has(kind)) cand.forEach((h, i) => (h.cosine = raw[i]));
    // nominees carry no lexical score — they enter at the pool floor and rank on cosine alone
    const floor = pool.length ? Math.min(...pool.map((h) => h.score)) : 0;
    const sN = minmax(cand.map((h, i) => (i < pool.length ? h.score : floor)));
    const cN = minmax(raw);
    return cand
      .map((h, i) => ({ h, f: sN[i] + this.embedWeight * cN[i] }))
      .sort((a, b) => b.f - a.f)
      .slice(0, n)
      .map((x) => ({ ...x.h, score: x.f })); // `score` = the value the list is ordered by (fused), never the pre-fusion BM25
  }

  /**
   * The **impact** view (§7): for a symbol, its blast radius and change-risk bucket. Computed on
   * demand — callees via a tree-sitter walk of the symbol's body, callers via an `rg -w` sweep
   * confirmed with tree-sitter; no LSP. Built around the §7.2 asymmetry (over-count safe,
   * under-count dangerous): connectivity may be overstated, but "isolated / low-risk" only ever
   * ships **hedged**. Returns `null` when the symbol isn't defined in the index.
   *
   * Requires `rg` (ripgrep) on PATH: without it the caller sweep can't run and a silent 0-caller
   * result would be a §7.2 false isolation, so this **throws** {@link RipgrepMissingError} rather
   * than under-count silently. (`recall()`/`index()`/`get()` don't use `rg` and are unaffected.)
   *
   * @param {string} symbol  the symbol name to assess
   * @param {{ file?: string }} [opts]  `file`: repo-relative path — assess only the definition in that file
   *   (`null` if none there). Callers stay name-based; other same-name definitions are hedged, never dropped.
   * @returns {Promise<import("./impact.js").Impact | null>}
   * @throws {RipgrepMissingError} when ripgrep (`rg`) is not on PATH
   * @category impact
   * @when Gauge the blast radius / change-risk of a symbol before editing it. The model calls this directly via MCP.
   * @fails Throws `RipgrepMissingError` when `rg` is not on PATH (rather than silently under-counting to a false "isolated"); returns `null` when the symbol isn't in the index.
   * @signature liteCtx.impact(symbol: string, opts?: { file?: string }) => Promise<Impact | null>
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * const view = await ctx.impact('parseConfig')
   * if (view) console.log(view.risk, view.callers.length, view.importedBy) // 'low' | 'medium' | 'high'
   * const one = await ctx.impact('parseConfig', { file: 'src/config.js' }) // pick one of several same-name defs
   */
  async impact(symbol, opts = {}) {
    const r = await computeImpact(this.store, this.root, this.include, symbol, opts);
    // a cold build that is running or was cut short (stored -stamp) has indexed only some files: callers in the
    // rest are invisible, so "low" could be a false isolation. Hedge it, first, so it is never missed.
    if (r && this.store.storedStamp() === -indexStamp()) {
      r.hedges.unshift("index is incomplete (a build is running or was stopped) — caller counts may be under-counted; run index");
    }
    return r;
  }

  /**
   * Describe one graph node — the substrate accessor (`getNode` returns STRUCTURE; `get` returns the
   * body). The graph is first-class public API: recall and impact are *views* over it, and so are the
   * future codegraph/contextgraph. Kind-agnostic — an indexed file's repo-relative path returns a
   * file node (its symbols as `chunks` + exact import-edge counts), a written-memory id returns a
   * zero-chunk, zero-edge node. Edge counts are the persisted `import` graph (exact); call
   * relationships are `impact()`'s on-demand job, never drawn as graph edges. Sync; `null` if unknown.
   * @param {string} id  an indexed file's repo-relative path, or a written-memory id
   * @returns {import("./store.js").GraphNode | null}
   */
  getNode(id) {
    return this.store.getNode(id);
  }

  /**
   * Walk the edge graph from `id` — the substrate navigator. BFS over persisted `import` edges (the
   * only persisted type; `call`/blast is `impact()`). `dir`: "out" = what `id` imports, "in" = what
   * imports it, "both" = the neighbourhood (default). `hops` is the depth (default 1, hard-capped at
   * 3 — navigation, not ranking; `truncated` flags the cap). Deduped, nearest-hop-wins, excludes the
   * seed. `edge` is generic so future non-code edges slot in unchanged. Sync.
   * @param {string} id
   * @param {{ edge?: string, dir?: "out"|"in"|"both", hops?: number }} [opts]
   * @returns {{ items: import("./store.js").RelatedNode[], truncated: boolean }}
   */
  related(id, opts = {}) {
    return this.store.related(id, opts);
  }

  /**
   * Fetch one stored item's full record by id — the body-access counterpart to `recall` (slice 9).
   * Recall returns ranked pointers (paths/ids); `get` returns the thing itself. Any id works:
   * a written-memory id (`"fact:auth-uses-jwt"`) returns the text exactly as remembered, and an
   * indexed file's repo-relative path (`"src/auth.js"`) returns the file read fresh from disk —
   * the index stores the *searchable surface*, not a copy of your files. `text` is `null` only
   * when an indexed file has vanished from disk since the last `index()` pass.
   *
   * Each `get` appends an `action: 'fetch'` row to the audit log — a **tagged weak signal**, kept
   * apart from recall's demand signal: you fetch what recall just returned, so counting fetches as
   * demand would double-count every retrieval (the fetch-toll). Nothing reads the tag yet; it earns
   * weight (if any) at the action-signal bench. `log: false` opts out, same as `recall`.
   *
   * A **blob** (a byte-exact upload, R3) returns its original bytes in `bytes` with `text: null` — the
   * round-trip is byte-identical. An **expired** row (R5) returns `null`, exactly like recall hides it.
   *
   * `scope` (multis M3 R2) **fences the direct handle** like `recall({scope})` fences discovery: a `get`
   * for a doc/blob tagged with a *different* scope returns `null` (a global/null-scope row stays visible
   * to every scope; fact/episode/file rows are unaffected). This is the load-bearing half of "one customer
   * never sees another's" — recall alone fences search, but ids can be guessed, so a customer-reachable
   * fetch must pass the requesting scope. Pass {@link GLOBAL} to fetch only shared-tier rows.
   *
   * Under `strictScope` (multis M3 fail-closed ask), a **bare `get(id)` THROWS** — because `get` can't
   * know a guessable id's scope without fetching it, so a missing scope on a strict store is a leak, not
   * a convenience. Pass a tenant `scope` or `GLOBAL` to fetch. With strictScope off, `get(id)` is unfenced
   * by id (the legacy behaviour), exactly as before.
   *
   * **Fetching ONE chunk instead of the whole file.** Pass the `startLine`/`endLine` from a recall
   * hit's {@link ChunkRef} and `text` is that chunk's body alone — the answer a pointer promised,
   * without dragging its whole file through context. The lines are a *handle you hand back*, never a
   * range you compute: they mean nothing except against the file the index actually saw.
   *
   * Which is why this is gated on the file's content hash. If the file changed since it was indexed,
   * those line numbers now describe *different code* — slicing by them returns another symbol's body,
   * silently, with no error. So a drifted file throws {@link StalePointerError} rather than guess. When
   * the hash matches, the indexed chunk and the live file are identical by construction, so the stored
   * body is served verbatim (no re-parse). Symbol names deliberately play no part: they are duplicated
   * (`recall` exists on both `LiteCtx` and `ScopedView`), renamed, and absent on ~40% of chunks — the
   * hash is the only anchor that holds for every chunk in every language.
   *
   * Recover by re-running {@link index} (a no-op pass is ~6ms) and re-`recall`ing for a fresh pointer.
   * A line range that matches no chunk returns `null` — never a silent fallback to the whole file. The one
   * exception to "exactly one chunk": for a markdown doc, a range that is an exact run of 2+ adjacent whole
   * section chunks (first starts at `startLine`, last ends at `endLine`, no gap) is served as those bodies
   * joined — same hash gate. Code chunks nest, so a code range must still equal a single chunk.
   *
   * Sync (no embedder involved). Returns `null` for an unknown id.
   *
   * @param {string} id  a written-memory id, a stashed payload's id, or an indexed file's repo-relative path
   * @param {{ log?: boolean, scope?: string | symbol, startLine?: number, endLine?: number }} [opts]
   *   `startLine`/`endLine` (0-based, inclusive) — a recall hit's `chunk` range; both or neither
   * @returns {Item | null}
   * @throws {StalePointerError} when a chunk is requested from a file that changed since indexing
   * @category recall
   * @when Fetch the full body behind a recall hit — a whole file/fact, or one chunk (code + its docstring) by line range (md: or an exact run of adjacent sections). The model calls this directly via MCP.
   * @fails Throws `StalePointerError` when a chunk range is requested from a file that changed since indexing (refuses rather than return different code); returns `null` for an unknown id or a range matching no chunk (or no exact run of adjacent md sections).
   * @signature liteCtx.get(id: string, opts?: { startLine?, endLine?, scope? }) => Item | null
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * const [hit] = await ctx.recall('backoff', { kind: 'code' })
   * // echo the hit's chunk range back as the address — nothing widens it
   * const chunk = ctx.get(hit.path, hit.chunk)
   */
  get(id, opts = {}) {
    // strictScope: a bare get(id) throws (can't fence a guessable id without a scope). GLOBAL → shared
    // tier only; a tenant scope → R2 handle fence; omitted (non-strict) → unfenced (owner-model intact).
    const rs = this._resolveReadScope(opts.scope, this.strictScope, "get(id)");
    // pass now → an expired direct doc/blob (R5) reads as gone; pass scope/global → another scope's row
    // reads as absent (R2 — fences the by-id handle, not only recall).
    const r = this.store.getItem(id, Date.now(), rs.scope, rs.globalOnly);
    if (!r) return null;
    const { startLine: sl, endLine: el } = opts;
    const wantChunk = sl != null && el != null;
    let text = r.text;
    if (r.source === "file") {
      if (!wantChunk) {
        try {
          text = readFileSync(join(this.root, r.path), "utf8");
        } catch {
          text = null; // indexed but gone from disk — stale until the next index() sweeps it
        }
      } else {
        const st = this._chunkState(r.path, sl, el);
        // drifted → throw: the caller asked for exactly this chunk and deserves to know why it can't
        // have it (and slicing anyway is a different symbol's body, silently). missing → null, matching
        // a whole-file get of a deleted path. Never falls back to the whole file.
        if (!st.ok && st.reason === "drifted") throw new StalePointerError(r.path);
        if (!st.ok || st.body === null) return null;
        text = st.body;
      }
    } else if (wantChunk) {
      return null; // written memory is stored whole, never chunked — there is no chunk to fetch
    }
    if (opts.log !== false) this.store.logRecall([{ path: r.path, kind: r.kind }], Date.now(), "fetch"); // demand log on the encoded key
    return { id: memId(r.path), kind: r.kind, format: r.format, source: r.source, provenance: r.provenance, occurredAt: r.occurred_at, text, bytes: r.bytes ?? null, meta: r.meta != null ? JSON.parse(r.meta) : null }; // W4: public id out
  }

  /**
   * Write a directly-authored memory — a `fact`/`episode`/`doc` with no file behind it (§3.2). This
   * is the write counterpart to `index()`: knowledge that isn't a file enters here. Upsert by `id`
   * (also the update/forget handle — recommend namespacing it, e.g. `"fact:auth-uses-jwt"`). Stored
   * **whole** (never chunked). Written rows are `source='direct'`, so `index()` never reconciles them
   * away; recall finds them like any other kind. Embeds the text when the embeddings tier is on.
   *
   * **Upsert is tenant-fenced (multis M4 W4): the `(scope, id)` pair is the supersede key.** Re-
   * `remember`ing the same `id` under the same `scope` REPLACES the prior value in place (one row, the
   * latest — so a restated fact never piles up). The SAME `id` under a DIFFERENT `scope` is a SEPARATE
   * row: one tenant can never overwrite another's memory by id (the row's physical key folds in the
   * owner; the public `id` you get back is unchanged). Detecting "same subject, new value" is the
   * caller's job — litectx supplies the keyed, fenced upsert mechanism.
   *
   * @param {string} id    caller key / identity (lands in the row's `path`)
   * @param {string} text  the content
   * @param {{ kind?: string, format?: string, by?: string, occurredAt?: number, meta?: Record<string, unknown>, injectionRisk?: "low"|"medium"|"high", scope?: string|symbol|null, expiresAt?: number|null }} [opts]
   *   `kind` ∈ {fact, episode, doc} (default `fact`); `by` = provenance `"human"|"agent"` (default
   *   `"agent"`); `injectionRisk` = OPTIONAL guardrails shape flag forwarded to a wired `writeGate`
   *   (litectx core never computes it — a guardrails tier sets it; ignored when no `writeGate`);
   *   `occurredAt` = episode timestamp (epoch ms, default now; ignored for non-episodes);
   *   `format` defaults to `md` for docs, `text` otherwise. `meta` = an opaque caller dict (RT-3 #3)
   *   stored verbatim and returned untouched by `get`/`recall` — small structured tags ({sessionId,
   *   tag, …}), NEVER searched or ranked; park large payloads in `stash`, not here. Re-`remember`ing
   *   without `meta` clears any prior meta. `scope` routes by kind: on a `doc` it tags the row's recall
   *   scope (multis M3 R2; with `expiresAt`/R5 retention, both default null = global/forever); on a
   *   `fact`/`episode` it sets the per-call `mem_scope.owner` (multis M4 — a tenant string fences that
   *   memory to one tenant on a shared instance, {@link GLOBAL} writes the shared tier, omitted uses the
   *   instance `owner`; under `strictScope`, omitted THROWS). Prefer a bound {@link scoped} view so the
   *   scope can't be forgotten. Doc `scope` usually set via {@link ingest}, not here directly.
   * @returns {Promise<void>}
   * @category memory
   * @when Persist a fact/episode/doc so it survives across sessions and is recallable by meaning. The model calls this directly via MCP.
   * @fails Throws when `kind` is not one of fact/episode/doc; under `strictScope`, throws when `scope` is omitted. Re-`remember`ing the same `(scope, id)` supersedes in place (no duplicate row).
   * @signature liteCtx.remember(id: string, text: string, opts?: { kind?, by?, occurredAt?, scope? }) => Promise<void>
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * await ctx.remember('pref-theme', 'user prefers dark mode', { kind: 'fact', by: 'human' })
   * await ctx.remember('ep-1', 'deploy failed on missing env var', { kind: 'episode' })
   */
  async remember(id, text, opts = {}) {
    const kind = opts.kind ?? "fact";
    if (!WRITE_KINDS.includes(kind)) {
      throw new Error(`remember: kind must be ${WRITE_KINDS.join(" | ")} (got "${kind}"); code/doc-from-file enter via index()`);
    }
    const by = opts.by ?? "agent";
    if (by !== "human" && by !== "agent") throw new Error(`remember: by must be "human" | "agent" (got "${by}")`);
    // scope routes by axis. DOC: `scope` → `doc_scope` (explicit or GLOBAL, else throw under strict).
    // MEMORY (multis M4): fact/episode `scope` → the per-call `mem_scope.owner` — a tenant string, GLOBAL
    // (→ null shared tier), or omitted (→ instance owner; under strict, THROW). So one shared instance
    // fences memory per tenant, and the two axes never cross (a doc scope never reaches mem_scope and
    // vice-versa). `owner === undefined` tells writeMemory "use the instance owner" (legacy single-tenant).
    const writeScope = kind === "doc" ? this._resolveWriteScope(opts.scope, this.strictScope, "remember({ kind: 'doc' })") : null;
    const writeOwner = kind === "doc" ? undefined : this._resolveMemWriteOwner(opts.scope, `remember({ kind: '${kind}' })`);
    // write-gate + audit (§10.1) — runs when EITHER a gate or an audit sink is wired. The gate (when
    // present) checks BEFORE any side effect (no embedding spent, no episode prune, no write), so a denied
    // write is a true no-op. litectx states the SOURCE (`provenance:by`) + passes through an optional
    // guardrails `injectionRisk` shape flag; the gate renders deny/ask, a deny throws and nothing persists
    // (the §6 line: litectx never makes the content judgment). The audit is the standalone paper-trail
    // (`WriteAudit`) — it fires whenever a sink is set, gate or not; an un-gated write records a synthetic
    // `allow` (reason "no-gate") so the trail is complete without forcing a gate to exist.
    if (this.writeGate || this.writeAudit) {
      const action = toWriteAction(id, text, { kind, provenance: by, meta: opts.meta, injectionRisk: opts.injectionRisk });
      const decision = this.writeGate ? await this.writeGate.check(action) : { outcome: "allow", reason: "no-gate" };
      if (this.writeAudit) this.writeAudit.emit(action, decision, Date.now());
      if (decision.outcome === "deny") throw new WriteDeniedError(id, decision);
    }
    const format = opts.format ?? (kind === "doc" ? "md" : "text");
    const occurredAt = kind === "episode" ? opts.occurredAt ?? Date.now() : null;
    // RT-3 #3: serialize the opaque caller dict to JSON once, here — the store holds bytes, the facade
    // owns the (de)serialization boundary. null when none → writeMemory clears any prior meta.
    const meta = opts.meta != null ? JSON.stringify(opts.meta) : null;
    const embedding = this.embeddings ? ((await this._embedSafe(text)) ?? undefined) : undefined;
    // slice 5b ephemerality: an episode write trims the scratchpad of PREVIOUSLY-accumulated episodes
    // past the rolling active window (anything that mattered was distilled into a durable fact, which
    // never prunes). Bounds the store with no cron; only episode writes grow the set, so that is where
    // it's trimmed. Pruned BEFORE the write so the episode the caller just authored — even one with an
    // explicit backdated occurredAt — is always honored, never deleted by its own write.
    if (kind === "episode") this.store.pruneStaleEpisodes(Date.now() - this.episodeWindowDays * DAY_MS);
    this.store.writeMemory({ id, text, kind, format, provenance: by, occurredAt, meta, embedding, scope: writeScope, owner: writeOwner, expiresAt: opts.expiresAt, createdAt: Date.now() });
  }

  /**
   * Forget directly-written memory (§3.2). Pass an `id` to drop one item, or a query for bulk
   * invalidation. **Only ever removes `source='direct'` rows** — an indexed file is never touched.
   * **Memory-only:** a stash is not memory — clean parked payloads with {@link evict} (a `forget`-by-id
   * no longer reaches the stash table). Returns the count removed.
   *
   * Query shapes:
   * - `{ id }` / `{ idPrefix }` — **precise** owner-blind delete by caller key. `id` drops one row;
   *   `idPrefix` drops a base id and all its `<base>#<n>` segments (the clean-re-ingest handle for a
   *   multi-segment {@link ingest} doc). Explicit by-key targets, like the string `forget('id')` form —
   *   **not** subject to the `strictScope` throw (that guards omission-based blind wipes, not by-id
   *   deletes). Ids are guessable, so a shared-store host should namespace them.
   * - `{ kind?, by? }` — owner-BLIND **bulk** delete across every tenant (legacy; unchanged). Reaches all
   *   `mem_scope.owner`s — only safe on a single-tenant instance. Under `strictScope` this THROWS.
   * - `{ scope, kind? }` — **tenant-fenced** (multis M4): deletes only that owner's `fact`+`episode`
   *   rows, the delete-side mirror of the {@link recall} owner fence. A tenant string → `mem_scope.owner
   *   = scope`; {@link GLOBAL} → the shared tier (`owner IS NULL`) ONLY — never a tenant's rows. Prefer
   *   the bound {@link ScopedView#forget}. A bare/`fact`/`episode` wipe is memory-only: the tenant's `doc`/blob
   *   uploads, other tenants' rows, and the stash are untouched. `{ scope, kind: 'doc' }` wipes that tenant's
   *   uploaded/written docs (keyed `scope\x1Eid` in the doc key namespace, so a same-id doc of another tenant or the shared tier is never hit). Under `strictScope` a
   *   scope-less memory forget THROWS — a tenant-blind wipe is unexpressible by omission.
   * - `{ scope, id }` / `{ scope, idPrefix }` — **tenant-fenced delete-by-key** (Feature B, 0.27.0):
   *   `{ id }`/`{ idPrefix }` COMBINE with the fence to drop one row / one id's segments for exactly that
   *   owner — the delete-side mirror of the W4 `(scope, id)` upsert. The fence is STRUCTURAL (the
   *   owner-qualified physical key): a foreign tenant's id matches nothing → **0**, the fence not
   *   id-matching decides. `{ scope, by }` still THROWS (`by` is owner-blind provenance; combined with a
   *   fence it is the omission-blind footgun — use base `{ by }` for an owner-blind provenance delete).
   *   The id forms reach the tenant's same-id `doc`/blob rows too (the doc axis is owner-qualified like the memory axis);
   *   the shared tier is reached only by `{ scope: GLOBAL, id }`.
   *
   * @param {string | { kind?: string, by?: string, scope?: string | symbol, id?: string, idPrefix?: string }} sel
   * @returns {number}
   * @category memory
   * @when Delete written memory — by id, by kind, or tenant-fenced by scope (the correct compliance/erasure primitive: it deletes now). The model calls this directly via MCP.
   * @fails Under `strictScope`, a scope-less memory forget throws (a tenant-blind wipe is unexpressible by omission); combining `{ scope, by }` throws (owner-blind provenance + a fence is the omission footgun). Scoped `{ scope, id }`/`{ scope, idPrefix }` also delete that tenant's own written/ingested docs (tenant-exact); never touches stash.
   * @signature liteCtx.forget(sel: string | { id?, kind?, by?, scope?, idPrefix? }) => number
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * ctx.forget('pref-theme')                        // one id
   * ctx.forget({ kind: 'episode' })                 // all episodes
   * ctx.scoped('tenant:acme').forget({ scope: 'tenant:acme' }) // right-to-erasure for one tenant
   */
  forget(sel) {
    if (typeof sel === "string") return this.store.forgetMemory({ id: sel });
    if ("scope" in sel) {
      // tenant-fenced forget (multis M4). Resolve the scope to a single mem_scope.owner the SAME way a
      // memory WRITE does (write/read/forget agree byte-for-byte): GLOBAL → null (shared tier), a string
      // → that owner, a missing scope under strictScope → THROW. Branching on `'scope' in sel` (not the
      // resolved value) keeps the legacy owner-blind path below byte-identical.
      if (sel.by != null) {
        // `by` (provenance) is an owner-BLIND axis; combined with a tenant fence it is the omission-blind
        // footgun (`scoped(A).forget({ by })` injects `scope: A`, silently dropping `by` → wipe all of A).
        // Still rejected — the owner fence is the boundary; use base `ctx.forget({ by })` for an owner-blind
        // provenance delete. (`{ id }`/`{ idPrefix }` no longer throw here — they combine, see below.)
        throw new Error("litectx: forget({ scope }) does not combine with { by } — the owner fence is the boundary; use base ctx.forget({ by }) for an owner-blind provenance delete");
      }
      // Feature B (0.27.0): `{ id }`/`{ idPrefix }` COMBINE with the tenant fence — a fenced delete-by-key,
      // the delete-side mirror of the W4 `(scope, id)` upsert. Without them, the whole-tenant wipe
      // (optionally narrowed by `{ kind }`), unchanged. The fence is structural (owner-qualified key in
      // the store): a foreign tenant's id returns 0, never reaches another owner's row.
      const precise = sel.id != null || sel.idPrefix != null;
      const owner = this._resolveMemWriteOwner(sel.scope, precise ? "forget({ scope, id })" : "forget({ scope })");
      return this.store.forgetMemory({ ownerFenced: true, owner, id: sel.id, idPrefix: sel.idPrefix, kind: sel.kind });
    }
    // PRECISE selectors (id / idPrefix) name exactly what to delete — owner-blind like the string
    // `forget('id')` form, and exempt from the strict throw (which guards omission-based blind wipes).
    // The BROAD query forms ({ kind } / { by }) are owner-blind by omission → fail closed under strict
    // (a tenant-blind wipe is unexpressible by omission; mirrors the read/write axes).
    const precise = sel.id != null || sel.idPrefix != null;
    if (!precise) {
      if (this.strictScope) throw new Error("litectx: forget requires an explicit scope under strictScope — pass a tenant scope string or GLOBAL (got none)");
      if (sel.kind == null && sel.by == null) throw new Error("forget(query) needs at least { id }, { idPrefix }, { kind }, { by }, or { scope }");
    }
    return this.store.forgetMemory({ id: sel.id, idPrefix: sel.idPrefix, kind: sel.kind, provenance: sel.by });
  }

  /**
   * Ingest an uploaded file (bytes + filename) — the third ingest path, distinct from {@link index}
   * (sweeps a disk root) and {@link remember} (stores text whole, unchunked). Built for transient chat
   * uploads (a buffer, not a repo file). Routed by extension (multis M3):
   *
   * - **md / pdf / docx** → converted to markdown, split into segments, each written as its own
   *   `source='direct'` `doc` row — so it ranks alongside `md` docs in `recall(q,{kind:'doc'})`,
   *   survives every `index()` pass, and carries its `format` ("md"|"pdf"|"docx") under `kind='doc'`.
   * - **txt / text / log / csv** → already plaintext (no parser, no peer dep): packed into
   *   passage-sized segments (blank-line paragraphs, else lines), stored exactly like the above with
   *   `format` ("txt"|"log"|"csv"; "text"→"txt"). CSV is chunked as raw text (no columnar parse).
   * - **everything else** (xlsx / xml / code / binary) → stored BYTE-EXACT as a blob; its
   *   **filename** is indexed for recall but the body is never parsed/chunked, and {@link get} returns
   *   the original bytes. Getting body-search for those types is the consumer's opt-in (send a chunkable type).
   *
   * Untrusted input is BOUNDED: oversized / over-page / slow / corrupt / encrypted / no-text inputs
   * throw a clear, specific error and write NOTHING (the index is left intact). The two parsers
   * (`pdfjs-dist`, `mammoth`) are optional peer deps, lazy-loaded on first chunkable ingest (a blob
   * needs neither). Every row may carry a `scope` (R2 — recall fences `scope ∪ null-global`) and an
   * `expiresAt` (R5 — excluded from recall/get once past, reclaimed by {@link purge}).
   *
   * **A wired `writeGate` screens the CHUNKABLE path only (per segment, via {@link remember}); a BLOB
   * write is NOT gated.** This is deliberate: the gate judges searchable *text* for injection-risk, and a
   * blob has none — its bytes are opaque and never reach an LLM (the only path that turns blob content
   * into context is converting + sending as md/pdf/docx, which IS the gated chunked route). Screen
   * uploads at the call site (size/type/AV) and treat retrieved bytes as untrusted on egress; don't rely
   * on `writeGate` for blobs.
   *
   * Re-ingesting the same `id` is an upsert: prior segments/blob of that document are dropped first, so
   * a shorter (or format-changed) re-ingest never leaves orphans.
   *
   * @param {Uint8Array} buffer  the file bytes (e.g. a chat upload)
   * @param {{ filename?: string, format?: string, id?: string, scope?: string|symbol|null, expiresAt?: number|null, meta?: Record<string, unknown>, maxSize?: number, maxPages?: number, parseTimeoutMs?: number }} [opts]
   *   `filename` drives extension routing; `format` overrides it; `id` = stable base id (else derived
   *   from the filename); `scope`/`expiresAt` = per-upload recall scope + retention (default null =
   *   global/forever); `meta` = opaque passthrough; `maxSize`/`maxPages`/`parseTimeoutMs` = the
   *   untrusted-input bounds (defaults 10 MB / 2000 / 30 s; `maxSize` also caps a blob).
   * @returns {Promise<{ id: string, kind: "doc", format: string, mode: "chunked" | "blob", chunks: number }>}
   * @category ingest
   * @when Store an uploaded document (pdf/docx/md/txt/csv/eml → chunked + searchable; anything else → byte-exact blob) with an optional per-upload scope.
   * @fails Throws when a required optional peer dep is missing (pdf → `pdfjs-dist`, docx → `mammoth`) or input exceeds `maxSize`/`maxPages`; under `strictScope`, throws when `scope` is omitted.
   * @signature liteCtx.ingest(buffer: Uint8Array, opts?: { filename?, format?, id?, scope?, expiresAt? }) => Promise<{ id, kind, format, mode, chunks }>
   * @example
   * import { readFileSync } from 'node:fs'
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * const res = await ctx.ingest(readFileSync('spec.pdf'), { filename: 'spec.pdf', scope: 'project:x' })
   * // res.mode === 'chunked', res.chunks > 0
   */
  async ingest(buffer, opts = {}) {
    if (!(buffer instanceof Uint8Array)) throw new Error("ingest: expected a Buffer/Uint8Array of file bytes");
    const cls = classifyDocument(opts.filename, opts.format);
    const id = opts.id ?? deriveDocId(opts.filename);
    // strictScope: ingest is ALWAYS the doc axis, so an explicit scope (or GLOBAL) is required. Resolve
    // once up front so a missing scope fails fast — BEFORE any (expensive, untrusted) parse work — and so
    // the blob branch has its stored scope value. The chunked branch passes the raw scope to remember,
    // which re-resolves identically (passing the resolved null would wrongly re-trip the strict throw).
    const writeScope = this._resolveWriteScope(opts.scope, this.strictScope, "ingest");
    if (cls.mode === "blob") {
      // byte-exact store (R3): no parser, body never chunked — the filename is the searchable surface.
      const maxSize = opts.maxSize ?? DEFAULT_MAX_SIZE;
      if (buffer.length > maxSize) throw new Error(`ingest: file exceeds maxSize (${buffer.length} > ${maxSize} bytes)`);
      const filename = opts.filename ?? `${id}.${cls.format}`;
      const meta = opts.meta != null ? JSON.stringify(opts.meta) : null;
      // upsert: drop any prior row/segments + bytes for this id UNDER THIS SCOPE only (a tenant-exact delete on the
      // owner-qualified doc key — another tenant's same-named upload is a separate row and must survive)
      this.store.forgetMemory({ ownerFenced: true, owner: writeScope, idPrefix: id, kind: "doc" });
      this.store.writeBlob({ id, bytes: buffer, filename, format: cls.format, meta, scope: writeScope, expiresAt: opts.expiresAt, createdAt: Date.now() });
      return { id, kind: "doc", format: cls.format, mode: "blob", chunks: 0 };
    }
    const { format, segments } = await documentToSegments(buffer, {
      mode: cls.mode,
      format: cls.format,
      maxSize: opts.maxSize,
      maxPages: opts.maxPages,
      parseTimeoutMs: opts.parseTimeoutMs,
    });
    // re-ingest = upsert: drop any prior segments/blob of THIS document under THIS scope first (direct rows only).
    this.store.forgetMemory({ ownerFenced: true, owner: writeScope, idPrefix: id, kind: "doc" });
    // one direct doc row per segment, ids `<base>#<n>` — each independently ranked + recallable.
    for (let i = 0; i < segments.length; i++) {
      await this.remember(`${id}#${i}`, segments[i], { kind: "doc", format, meta: opts.meta, scope: opts.scope, expiresAt: opts.expiresAt });
    }
    return { id, kind: "doc", format, mode: "chunked", chunks: segments.length };
  }

  /**
   * Reclaim expired uploads (multis M3 R5) — the retention sweep's mechanism. Every direct doc/blob row
   * whose `expiresAt` has passed `now` (default `Date.now()`) is deleted and its storage (including the
   * byte-exact blob) reclaimed, leaving no orphans. The CONSUMER owns the schedule (when/how often);
   * litectx owns the delete. Note recall/get already EXCLUDE expired rows the instant they expire — so
   * this is a storage-reclamation pass, not a correctness gate. Returns the number of rows reclaimed.
   * @param {{ now?: number }} [opts]  `now` = the cutoff (epoch ms); rows with `expiresAt <= now` go
   * @returns {number}
   * @category ingest
   * @when Reclaim storage from expired doc/blob uploads — a scheduled retention sweep (recall already excludes expired rows live).
   * @fails Does not throw; returns the count of rows reclaimed (0 when nothing has expired).
   * @signature liteCtx.purge(opts?: { now?: number }) => number
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * const reclaimed = ctx.purge() // rows whose expiresAt has passed
   */
  purge(opts = {}) {
    return this.store.purge(opts.now ?? Date.now());
  }

  /**
   * Park a payload in the keyed agent-context store and return its handle — the durable half of
   * **restorable compression** (R-C4). The caller drops a large payload (a tool result, a fetched
   * page, a file dump) from its context window, keeping only the cheap handle (`id`); {@link get}
   * rehydrates the full text on demand and {@link evict} drops it when truly done. A stash is **not
   * memory**: it is never indexed and never recalled (it lives in no FTS table, so recall can't
   * surface it on any kind) and never auto-pruned — it is addressable only by exact `id`. Upsert by
   * `id` (also the rehydrate/evict handle; namespace it, e.g. `"stash:toolresult-42"`). Sync — a
   * stash is never embedded (it isn't meaning-searchable), which is the whole point.
   *
   * @param {string} id    caller-chosen handle / identity
   * @param {string} text  the payload to park
   * @returns {void}
   * @category CE
   * @when Drop a large payload (tool result, page dump) from the context window, keeping only a cheap handle to rehydrate later. API-only — adopter code chooses this, never a model verb.
   * @fails Does not throw; upserts by `id` (a re-stash replaces). A stash is never indexed or recalled — reachable only by exact `id` via `get`/`peek`/`evict`.
   * @signature liteCtx.stash(id: string, text: string) => void
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * ctx.stash('stash:toolresult-42', hugeToolOutput)
   * // later: const full = ctx.get('stash:toolresult-42')
   */
  stash(id, text) {
    this.store.writeStash({ id, text, createdAt: Date.now() });
  }

  /**
   * Peek a stashed payload (R-I3 handle / lazy-load): a cheap **head+tail** preview of a parked blob
   * *without* rehydrating it — the read-half of {@link stash}. Where {@link get} pays the whole
   * payload's tokens back, `peek` returns only `{ id, bytes, head, tail, createdAt, truncated }`: a
   * fixed-length prefix *and suffix* (the conclusion — exit code, failing frame, closing structure —
   * lives at the end), the true byte size, the parked-at time, and whether a middle span is elided
   * (`tail` is empty when the head already holds the whole payload). The agent reasons over the handle
   * and calls {@link get} to load the full body *only if it decides it needs it*. The win is the
   * **bounded result** — only ~head+tail bytes return to the caller, never the whole blob, so the
   * payload stays out of its context/token budget. (Not a DB-time win: SQLite reads the column to slice
   * it, so peek's local compute scales with payload size — `get` it directly if you'll load it anyway.)
   * **Stash-only**: recall owns ranked retrieval over memory; a stash is a dumb keyed blob, so `peek`
   * carries no weights and no ranking. Null for an unknown id.
   *
   * @param {string} id  a stashed payload's id (as passed to {@link stash})
   * @returns {{ id: string, bytes: number, head: string, tail: string, createdAt: number, truncated: boolean } | null}
   * @category CE
   * @when Preview a stashed payload's head+tail without paying its full tokens — decide whether to rehydrate. API-only.
   * @fails Does not throw; returns `null` for an unknown id.
   * @signature liteCtx.peek(id: string) => { id, bytes, head, tail, createdAt, truncated } | null
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * const p = ctx.peek('stash:toolresult-42')
   * if (p?.truncated) { const full = ctx.get('stash:toolresult-42') }
   */
  peek(id) {
    return this.store.peekStash(id);
  }

  /**
   * Evict parked stashes (R-C4 housekeeping) — the runtime's stash deleter, the cleanup half of
   * {@link stash}. **API-only** (§10.5: a stash is orchestration plumbing, never a model verb) and
   * **stash-only**: unlike {@link forget} (which invalidates durable memory), `evict` can never reach a
   * fact/episode — a bulk age/size sweep is safe by construction (only the `stash` table is touched).
   * Pass an `id` to drop one parked payload, or a policy: `{ olderThan }` (epoch-ms floor — evict anything
   * parked before it) and/or `{ maxCount }` (keep only the newest N, evict the rest). When both are given
   * they apply in turn (age first, then count). The runtime owns the *policy* (which/when); litectx owns
   * the *delete*. Returns the count removed.
   *
   * @param {string | { olderThan?: number, maxCount?: number }} sel
   * @returns {number}
   * @category CE
   * @when Drop parked stashes when done — one id, or a bulk age/size policy. API-only; stash-only (never reaches memory).
   * @fails Does not throw; returns the count removed. Cannot touch a fact/episode by construction — only the stash table.
   * @signature liteCtx.evict(sel: string | { olderThan?, maxCount? }) => number
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * ctx.evict('stash:toolresult-42')          // one payload
   * ctx.evict({ maxCount: 100 })              // keep newest 100
   */
  evict(sel) {
    if (typeof sel === "string") return this.store.evictStash({ id: sel });
    let removed = 0;
    let applied = false;
    if (sel.olderThan != null) (removed += this.store.evictStash({ olderThan: sel.olderThan })), (applied = true);
    if (sel.maxCount != null) (removed += this.store.evictStash({ maxCount: sel.maxCount })), (applied = true);
    if (!applied) throw new Error("evict(policy) needs an id string, { olderThan }, and/or { maxCount }");
    return removed;
  }

  /**
   * Human-in-the-loop review candidates (§3.2): agent-asserted facts whose recall count has crossed
   * `threshold`. The intended loop is the **consumer's** — it shows each candidate to a human who
   * either validates it (re-`remember(id, text, { by: "human" })`, promoting it to durable/high-trust)
   * or invalidates it (`forget(id)`). litectx supplies only the candidate set + those two actions;
   * the threshold and the review flow are the consumer's. Review is earned by use, so a human never
   * sees every agent fact — only the ones that proved useful.
   *
   * `scope` (multis M4) fences the candidate set to one tenant on a shared instance, exactly like
   * `recall({ kind: 'fact', scope })`: a tenant string → that owner's facts only; {@link GLOBAL} → the
   * shared tier only; omitted → the instance owner (under `strictScope`, omitted THROWS — fail-closed).
   * Prefer the bound {@link ScopedView#reviewCandidates} so the scope can't be forgotten.
   * @param {number} [threshold=5]
   * @param {{ scope?: string | symbol }} [opts]
   * @returns {{ path: string, hits: number }[]}
   * @category memory
   * @when Surface agent-asserted facts that proved useful (recalled ≥ threshold) for a human to validate or discard.
   * @fails Under `strictScope`, throws when `scope` is omitted; otherwise returns `[]` when nothing crossed the threshold.
   * @signature liteCtx.reviewCandidates(threshold?: number, opts?: { scope? }) => { path, hits }[]
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * for (const c of ctx.reviewCandidates(5)) {
   *   // show c.path to a human → validate (re-remember by:'human') or forget
   * }
   */
  reviewCandidates(threshold = 5, opts = {}) {
    const ms = this._resolveMemReadScope(opts.scope, "reviewCandidates");
    return this.store.reviewCandidates(threshold, { memOwner: ms.memOwner, memSeeAll: ms.memSeeAll }).map((c) => ({ ...c, path: memId(c.path) })); // W4: public id out
  }

  /**
   * Episode promotion candidates (§14 #4 view #4, slice 5b) — the agent-side first rung of the
   * promotion ladder. Returns agent-written `episode`s **recalled, then fetched** (`get`) at least `threshold`
   * times within the
   * rolling active window (`episodeWindowDays`, default 30 — older episodes have decayed out and
   * self-prune on the next episode write). The window floor here is the SAME knob the prune uses, so a
   * candidate is never surfaced after it would have been pruned. The intended loop is the **consumer's agent**: read each
   * candidate (`get(id)`), distil a durable `fact` via `remember(id, text, { kind: "fact", by:
   * "agent" })` — which then rides the existing `reviewCandidates(5)` → human-validate path. litectx
   * **flags, never summarizes** (no extraction LLM): it supplies the trigger; the agent writes the
   * fact. The count gates **distillation, never ranking** — a frequently-recalled episode does not
   * rank higher (that would be the feedback loop §4 forbids). Threshold defaults higher than facts'
   * review (10 vs 5): episodes are noisier and more numerous.
   *
   * `hits` counts distinct recall→fetch cycles: each recall of the id counts at most once, and only if a `get`
   * follows it before the next recall (an AND, not a sum: one recall + ten gets is 1; a fetch with no prior
   * recall counts nothing, and recalls alone never count).
   * `recall({ body: true })` hands bodies back without a `get`, so it also logs a fetch per fact/episode hit
   * returned with a body — for those callers the signal is "returned with body", no stronger than before.
   * `reviewCandidates` (facts) is unchanged: it still counts recalls.
   *
   * Unlike `reviewCandidates` (where a human re-`remember` flips provenance and drops the row),
   * distilling does not remove an episode — it stays a candidate until it ages out of the window (or
   * the consumer `forget`s it post-distillation). Re-distilling is harmless: the agent's fact id is a
   * stable handle, so a second pass upserts the same fact rather than duplicating it.
   *
   * `scope` (multis M4) fences the candidate set to one tenant on a shared instance, exactly like
   * {@link reviewCandidates} (tenant string → that owner; {@link GLOBAL} → shared tier; omitted → the
   * instance owner, or THROW under `strictScope`). Prefer the bound {@link ScopedView#promotionCandidates}.
   * @param {number} [threshold=10]
   * @param {{ scope?: string | symbol }} [opts]
   * @returns {{ path: string, hits: number }[]}
   * @category memory
   * @when Find episodes with enough distinct recall→fetch cycles to distil into durable facts — the agent-side rung of the promotion ladder. Exposed to the model via MCP.
   * @fails Under `strictScope`, throws when `scope` is omitted; otherwise returns `[]`. litectx flags candidates, never summarizes them (no extraction LLM).
   * @signature liteCtx.promotionCandidates(threshold?: number, opts?: { scope? }) => { path, hits }[]
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * for (const c of ctx.promotionCandidates(10)) {
   *   const ep = ctx.get(c.path)      // read it, distil, then:
   *   // await ctx.remember(factId, distilled, { kind: 'fact', by: 'agent' })
   * }
   */
  promotionCandidates(threshold = EPISODE_PROMOTE_THRESHOLD, opts = {}) {
    const ms = this._resolveMemReadScope(opts.scope, "promotionCandidates");
    return this.store.promotionCandidates({ threshold, since: Date.now() - this.episodeWindowDays * DAY_MS, memOwner: ms.memOwner, memSeeAll: ms.memSeeAll }).map((c) => ({ ...c, path: memId(c.path) })); // W4: public id out
  }

  /**
   * "What was I working on" (§14 #4 view #3, slice 5a): the code/doc chunks litectx witnessed edited
   * most recently — newest first — inside a recency window. Each `index()` pass that sees a chunk's
   * body change (added or modified vs the stored node) logs an edit; a cold first/`force` build logs
   * nothing (loading isn't editing), so this stays empty until real edits are observed.
   *
   * An **isolated** read by design: it reads the witnessed edit log and never the ranking path, so it
   * cannot regress recall — the edit→recall re-rank ships at zero (falsified repo-dependent, §14 #4).
   * The edit signal's home is here (next-use / "where was I"), not in search scores.
   *
   * @param {{ days?: number, since?: number, limit?: number }} [opts]
   *   `since` (epoch ms) sets the window floor explicitly; otherwise `days` back from now (default 7).
   *   `limit` caps rows (default 20).
   * @returns {{ id: string, symbol: string|null, kind: string, lastEditedAt: number, edits: number }[]}
   *   `id` is the chunk's file path (feed it to `get`); `symbol` localizes within the file (null for a
   *   file's anonymous chunks, collapsed to one row); `edits` is how many index passes (sessions)
   *   changed it in the window; sorted by `lastEditedAt` desc.
   * @category memory
   * @when Answer "what was I working on" — the code/doc chunks litectx witnessed edited most recently.
   * @fails Does not throw; empty until real edits are observed (a cold/`force` first build logs none — loading isn't editing).
   * @signature liteCtx.recentActivity(opts?: { days?, since?, limit? }) => { id, symbol, kind, lastEditedAt, edits }[]
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * const recent = ctx.recentActivity({ days: 3 }) // newest edits first
   */
  recentActivity(opts = {}) {
    const since = opts.since ?? Date.now() - (opts.days ?? 7) * 86_400_000;
    return this.store.recentActivity({ since, limit: opts.limit ?? 20 });
  }

  /**
   * Recent written memory, newest first — the recency sibling of `recall` for the empty-FTS-match
   * fallback. When a query carries no usable term (an all-stopword "what did I say"), `recall` returns
   * `[]` (no relevance to rank on); call `recentMemory` to ground the agent on its latest memory for the
   * scope instead. **The consumer owns the policy** (when to fall back); litectx owns the mechanism — so
   * it is a separate verb, not a `recall` flag (which would mix recency into a relevance ranking and let
   * it pollute the demand signal).
   *
   * **Two axes, picked by `kind` (multis M3 doc → M4 R3 memory):**
   * - `kind` omitted or `'doc'` → the DOC axis (default; byte-identical to the original verb). Direct
   *   `doc` rows (written via {@link ingest}/{@link remember}; blobs by filename), ordered by write time,
   *   fenced to `scope ∪ null-global` on `doc_scope.scope`, **expiry-aware** (R5 — expired excluded). Under
   *   `strictScope` a missing `scope` THROWS (same as `recall({kind:'doc'})`/`get`/`ingest`).
   * - `kind: 'fact' | 'episode'` (or an array of them) → the MEMORY axis (R3). `fact`/`episode` rows for
   *   the tenant, ordered by **`occurred_at` (episodes) / `created_at` (facts)** newest-first, fenced on
   *   `mem_scope.owner` (`tenant ∪ shared`, session-aware) — the SAME fence as `recall`/`get` on memory, so
   *   it can never surface another tenant's rows. Under `strictScope` a missing `scope` THROWS. No per-row
   *   expiry on this axis (episode staleness is the rolling-window prune — `episodeWindowDays`, default
   *   30; pruned rows are already gone).
   *
   * The two axes resolve scope differently (`doc_scope` vs `mem_scope.owner`), so a single call mixes ONE
   * axis only: `doc` with `fact`/`episode` together THROWS — call once per axis (they are distinct stores).
   * Pass {@link GLOBAL} for the shared tier on either.
   *
   * Each row is a `recall`-shaped hit (`{ path, kind, format }`) plus `createdAt` (epoch ms; `null` if
   * written before the column shipped — sorted last), `occurredAt` on memory rows (epoch ms; `null` for a
   * fact), the opaque `meta` when present (where the caller parks `role`/turn markers for faithful history
   * reconstruction), and `body` when `body:true` (VERBATIM stored text; `null` for a blob — fetch its bytes
   * with {@link get}). It does NOT log a recall: recency is not query-demand, so counting it would inflate
   * `use` for whatever is newest.
   *
   * @param {{ scope?: string | symbol, kind?: string | string[], n?: number, body?: boolean }} [opts]
   * @returns {(Omit<import("./store.js").Hit, "score" | "keyword"> & { createdAt: number|null, occurredAt?: number|null })[]}
   * @category memory
   * @when Ground on the latest written memory when a query has no rankable term (all-stopword "what did I say") and `recall` returns `[]`. Exposed to the model via MCP.
   * @fails Under `strictScope`, throws when `scope` is omitted; throws if one call mixes the doc axis with fact/episode (distinct scope stores). Logs no recall (recency is not demand).
   * @signature liteCtx.recentMemory(opts?: { kind?, scope?, n?, body? }) => (Hit & { createdAt, occurredAt? })[]
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * const latest = ctx.recentMemory({ kind: 'episode', n: 5, body: true })
   */
  recentMemory(opts = {}) {
    const kinds = Array.isArray(opts.kind) ? opts.kind : [opts.kind ?? "doc"];
    const bad = kinds.filter((k) => k !== "doc" && k !== "fact" && k !== "episode");
    if (bad.length) throw new Error(`recentMemory: kind must be doc | fact | episode (got "${bad.join(", ")}")`);
    const wantsDoc = kinds.includes("doc");
    const memKinds = kinds.filter((k) => k === "fact" || k === "episode");
    if (wantsDoc && memKinds.length) {
      // the doc axis fences on doc_scope.scope, the memory axis on mem_scope.owner — distinct stores with
      // distinct scope resolution. Mixing them in one call has no single fence; the caller queries per axis.
      throw new Error("recentMemory: doc and fact/episode are separate scope axes — call once per axis (doc_scope vs mem_scope.owner)");
    }
    const hits = wantsDoc
      ? (() => {
          const rs = this._resolveReadScope(opts.scope, this.strictScope, "recentMemory");
          return this.store.recentMemory({ scope: rs.scope, seeAll: rs.seeAll, now: Date.now(), limit: opts.n ?? 10 });
        })()
      : (() => {
          const rs = this._resolveMemReadScope(opts.scope, "recentMemory");
          return this.store.recentMemoryMem({ kinds: memKinds, memOwner: rs.memOwner, memSeeAll: rs.memSeeAll, limit: opts.n ?? 10 });
        })();
    // _attachMeta/_attachBodies mutate in place reading only path/chunk/meta/body — never `score`, which
    // these unranked recency rows don't carry (their param is `Omit<Hit,"score">[]`, so no score lie).
    this._attachMeta(hits); // RT-3 #3: opaque caller metadata, verbatim (no-op when none)
    if (opts.body) this._attachBodies(hits); // verbatim stored text (null for a blob)
    for (const h of hits) h.path = memId(h.path); // W4: public id out (no-op on the doc axis); AFTER meta/body fill, which key on the encoded path
    return hits;
  }

  /**
   * Exhaustive, scope-aware, deterministic, paginated read of ONE memory kind — the structural opposite
   * of {@link recall} (FTS-gated + ranked + capped, so it MISSES the tail by design; measured 0.05–0.24
   * recall on a "how many" ask). For batch "count / all of them" operations (bareagent RLM `scan` over
   * accrued memory): no query, no ranking, no embedder — an ordered `rowid` table read that runs
   * identically with the embeddings tier on or off. **API-only, never model-callable** (like `stash`):
   * the deterministic scan orchestrator is the only caller — an LLM must never say "dump everything".
   *
   * Unioning every page (`offset` 0 until `nextOffset === null`) yields EXACTLY the rows of `kind`
   * visible to this scope — gapless, no dupes (the load-bearing property). Scope-fenced on
   * `mem_scope.owner` via the SAME resolver {@link recall}/{@link count} use, so a scoped instance sees
   * its own ∪ shared only (pass {@link GLOBAL} for the shared tier; under `strictScope` a missing scope
   * THROWS). `total` is the scoped count of the kind; `nextOffset = offset + items.length` while rows
   * remain, else `null`. `body:true` inlines the VERBATIM stored text (same path as `recall({body:true})`).
   * Writes NO recall audit log — a full scan is batch tooling, not user demand.
   *
   * v1 is the **memory axis only** (`fact`/`episode` — the scan targets). `code`/`doc` enumeration (a
   * second expiry-aware `doc_scope` path, file-granular) lands when a codebase-scan consumer exists.
   *
   * Async to match the `recall` family's signature (no embedder is actually touched).
   *
   * @param {{ kind: 'fact'|'episode', scope?: string | symbol, offset?: number, limit?: number, body?: boolean }} opts
   * @returns {Promise<{ items: EnumItem[], total: number, offset: number, nextOffset: number | null }>}
   * @category memory
   * @when Read ALL memory of one kind, gapless + paginated, for "count / all of them" questions recall can't answer (it's ranked + capped). API-only.
   * @fails Throws when `kind` isn't fact/episode, or `offset`/`limit` are not valid non-negative/positive integers; under `strictScope`, throws when `scope` is omitted.
   * @signature liteCtx.enumerate(opts: { kind: 'fact'|'episode', scope?, offset?, limit?, body? }) => Promise<{ items, total, offset, nextOffset }>
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * let offset = 0, all = []
   * do { const p = await ctx.enumerate({ kind: 'fact', offset }); all.push(...p.items); offset = p.nextOffset } while (offset !== null)
   */
  async enumerate(opts) {
    const { kind, offset = 0, limit = 100, body = false } = opts ?? {}; // clean validation throw, not a raw TypeError, on a no-arg JS call
    if (kind !== "fact" && kind !== "episode")
      throw new Error(`enumerate: kind must be fact | episode (got "${kind}") — v1 is the memory axis only`);
    if (!Number.isInteger(offset) || offset < 0) throw new Error(`enumerate: offset must be a non-negative integer (got ${offset})`);
    if (!Number.isInteger(limit) || limit <= 0) throw new Error(`enumerate: limit must be a positive integer (got ${limit})`);
    const rs = this._resolveMemReadScope(opts.scope, "enumerate");
    const total = this.store.countMem({ kinds: [kind], memOwner: rs.memOwner, memSeeAll: rs.memSeeAll });
    const items = this.store.enumerateMem({ kind, memOwner: rs.memOwner, memSeeAll: rs.memSeeAll, offset, limit });
    this._attachMeta(items); // opaque caller metadata, verbatim (no-op when none)
    if (body) this._attachBodies(items); // verbatim stored text
    for (const it of items) it.path = memId(it.path); // W4: public id out — AFTER meta/body fill, which key on the encoded path
    // gapless stop: only past the last row does items.length stop short of `limit` AND offset+len reach total.
    const nextOffset = offset + items.length < total ? offset + items.length : null;
    return { items, total, offset, nextOffset };
  }

  /**
   * Has this store had at least one `index()` pass? A cheap read that creates nothing: `false` for a folder
   * nobody has indexed (a fresh root, or one holding only `remember()`ed memory), `true` once a whole-index pass
   * has run (even one cut short) or a `paths`-scoped pass has indexed any file. `recall`'s return is unchanged —
   * an empty result does not say whether the folder is empty or just unindexed; this does.
   * @returns {boolean}
   * @category index
   * @when Tell "nothing matched" from "this folder was never indexed" before trusting an empty recall — the MCP server adds a note when it is false.
   * @signature liteCtx.indexed: boolean
   * @fails Throws after `close()` (the database connection is not open).
   * @example
   * const ctx = new LiteCtx({ root })
   * if (!ctx.indexed) await ctx.index()
   */
  get indexed() {
    return this.store.isIndexed();
  }

  /** @returns {number} total stored items — indexed documents + written memory */
  size() {
    return this.store.count();
  }

  /**
   * Count a tenant's written memory by kind (multis M4 O1) — for "you have N facts / M episodes / K docs
   * here" surfaces (`/memory`, `/docs`) without pulling rows. Tenant-fenced + expiry-aware on the SAME
   * predicates as {@link recall}/{@link recentMemory}: `fact`/`episode` fence on `mem_scope.owner`,
   * direct `doc` on `doc_scope.scope` (expired excluded). Unlike `recentMemory`, a count is purely
   * additive, so `kind` MAY span both axes in one call — each kind is counted under its own fence and
   * the totals summed (a tenant's facts ∪ shared + its live docs ∪ shared). `scope` resolves once per
   * axis touched (so under `strictScope` a missing scope THROWS exactly as the read verbs do); pass
   * {@link GLOBAL} for the shared tier. `code`/file rows are repo-global — out of scope here (use
   * {@link size} for the grand total).
   * @param {{ scope?: string | symbol, kind?: string | string[] }} [opts]  `kind` ⊆ {fact, episode, doc};
   *   omitted → all three (the tenant's whole writable memory). Single kind or array.
   * @returns {number}
   * @category memory
   * @when Report how much memory a tenant holds ("N facts / M episodes / K docs") without pulling rows.
   * @fails Throws when `kind` isn't a subset of fact/episode/doc; under `strictScope`, throws when `scope` is omitted.
   * @signature liteCtx.count(opts?: { scope?, kind? }) => number
   * @example
   * import { LiteCtx } from 'litectx'
   * const ctx = new LiteCtx({ root: process.cwd() })
   * const facts = ctx.count({ kind: 'fact' })
   * const all = ctx.count() // fact + episode + doc for this tenant
   */
  count(opts = {}) {
    const kinds = Array.isArray(opts.kind) ? opts.kind : opts.kind ? [opts.kind] : ["fact", "episode", "doc"];
    const bad = kinds.filter((k) => k !== "fact" && k !== "episode" && k !== "doc");
    if (bad.length) throw new Error(`count: kind must be fact | episode | doc (got "${bad.join(", ")}")`);
    let total = 0;
    const memKinds = kinds.filter((k) => k === "fact" || k === "episode");
    if (memKinds.length) {
      const rs = this._resolveMemReadScope(opts.scope, "count");
      total += this.store.countMem({ kinds: memKinds, memOwner: rs.memOwner, memSeeAll: rs.memSeeAll });
    }
    if (kinds.includes("doc")) {
      const rs = this._resolveReadScope(opts.scope, this.strictScope, "count");
      total += this.store.countDoc({ scope: rs.scope, seeAll: rs.seeAll, now: Date.now() });
    }
    return total;
  }

  close() {
    this.store.close();
  }
}

/**
 * A scope-bound facade over a {@link LiteCtx} (multis M3 fail-closed ask). Created by {@link LiteCtx#scoped},
 * never directly. Every doc-axis verb carries the view's bound scope automatically; there is no per-call
 * `scope` to pass, so it cannot be forgotten — the structural fix that mirrors how the memory axis binds
 * `owner`/`session` once on the instance. The bound scope is final: any `scope` in a call's opts is ignored.
 */
export class ScopedView {
  /** @param {LiteCtx} ctx  the underlying instance @param {string | symbol} scope  the bound scope (string | GLOBAL) */
  constructor(ctx, scope) {
    /** @type {LiteCtx} */
    this._ctx = ctx;
    /** @type {string | symbol} */
    this._scope = scope;
  }

  /** Scope-bound {@link LiteCtx#recall}. @param {string} query @param {{ kind?: string | string[], n?: number, log?: boolean, body?: boolean }} [opts] */
  recall(query, opts = {}) {
    // narrow `kind` so the call lands on a single recall overload (the union satisfies neither directly);
    // `kind:` after the spread overrides `...opts`'s widened type with the narrowed one.
    return typeof opts.kind === "string"
      ? this._ctx.recall(query, { ...opts, kind: opts.kind, scope: this._scope })
      : this._ctx.recall(query, { ...opts, kind: opts.kind, scope: this._scope });
  }

  /**
   * Scope-bound {@link LiteCtx#get}. Carries the chunk fetch (`startLine`/`endLine`) through unchanged.
   * @param {string} id
   * @param {{ log?: boolean, startLine?: number, endLine?: number }} [opts]
   */
  get(id, opts = {}) {
    return this._ctx.get(id, { ...opts, scope: this._scope });
  }

  /** Scope-bound {@link LiteCtx#recentMemory}. @param {{ kind?: string | string[], n?: number, body?: boolean }} [opts] */
  recentMemory(opts = {}) {
    return this._ctx.recentMemory({ ...opts, scope: this._scope });
  }

  /** Scope-bound {@link LiteCtx#count} (multis M4 O1). @param {{ kind?: string | string[] }} [opts] */
  count(opts = {}) {
    return this._ctx.count({ ...opts, scope: this._scope });
  }

  /** Scope-bound {@link LiteCtx#enumerate} (bareagent RLM scan). @param {{ kind: 'fact'|'episode', offset?: number, limit?: number, body?: boolean }} opts */
  enumerate(opts) {
    return this._ctx.enumerate({ ...opts, scope: this._scope });
  }

  /** Scope-bound {@link LiteCtx#reviewCandidates} (multis M4). @param {number} [threshold=5] */
  reviewCandidates(threshold) {
    return this._ctx.reviewCandidates(threshold, { scope: this._scope });
  }

  /** Scope-bound {@link LiteCtx#promotionCandidates} (multis M4). @param {number} [threshold=10] */
  promotionCandidates(threshold) {
    return this._ctx.promotionCandidates(threshold, { scope: this._scope });
  }

  /** Scope-bound {@link LiteCtx#ingest}. @param {Uint8Array} buffer @param {{ filename?: string, format?: string, id?: string, expiresAt?: number|null, meta?: Record<string, unknown>, maxSize?: number, maxPages?: number, parseTimeoutMs?: number }} [opts] */
  ingest(buffer, opts = {}) {
    return this._ctx.ingest(buffer, { ...opts, scope: this._scope });
  }

  /** Scope-bound {@link LiteCtx#remember}. @param {string} id @param {string} text @param {{ kind?: string, format?: string, by?: string, occurredAt?: number, meta?: Record<string, unknown>, injectionRisk?: "low"|"medium"|"high", expiresAt?: number|null }} [opts] */
  remember(id, text, opts = {}) {
    return this._ctx.remember(id, text, { ...opts, scope: this._scope });
  }

  /** Scope-bound {@link LiteCtx#forget} (multis M4) — deletes ONLY the bound tenant's `fact`+`episode` memory. `{ id }` / `{ idPrefix }` (Feature B, 0.27.0) delete one row / one id's segments BY KEY, tenant-fenced (a foreign tenant's id → 0, the fence not id-matching decides — the delete-side mirror of the W4 `(scope, id)` upsert); a bare call (or `{ kind }`) wipes the whole bound tenant. `{ by }` is still rejected (owner-blind provenance — use base `ctx.forget({ by })`). The bound scope can't be omitted (fail-closed under strictScope). @param {{ kind?: string, id?: string, idPrefix?: string }} [sel] @returns {number} */
  forget(sel = {}) {
    return this._ctx.forget({ ...sel, scope: this._scope });
  }
}

export { RipgrepMissingError } from "./impact.js";
export { Store } from "./store.js";
export { splitIdent, keywords, ftsMatch } from "./tokenize.js";
export { Embedder, cosine } from "./embedder.js";
export { compress, COMPRESS_LEVELS } from "./compress.js";
export { assemble, summaryWindow, trim } from "./assemble.js";
export { liteCtxAsStore } from "./memory-store.js";
export { toWriteAction, WriteAudit, WriteDeniedError } from "./writegate.js";
export { observe, ContextGraph, PRIMITIVES, VERBS_BY_PRIMITIVE, PRIMITIVE } from "./contextgraph.js";
