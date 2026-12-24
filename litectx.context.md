# litectx — Integration Guide

The complete adopter contract: every config option, the full public API, the
scope boundaries, and the sharp edges. The README is the pitch; this is the file
you point an integrating agent at. For the design rationale behind the refusals,
the repo-only PRD (`docs/product/litectx-prd.md`) is the authority —
but everything you need to *use* litectx is here.

> **Status (important — read first).** litectx is in **active early build**. This
> document describes the contract **as actually shipped** (slices 0–11: incremental
> indexing, symbol chunking, kind-scoped recall, import edges + spreading, git
> grounding, the `impact` view incl. the slice-5b barrel/alias mitigation, the
> opt-in **embeddings** tier incl. written-kind **KNN union** (paraphrase recall),
> the **write path** — `remember`/`forget` for facts/episodes/direct docs —
> chunk-granular recall, `get(id)` body
> access, and the two consumption surfaces: the **CLI** and the stdio **MCP server**). Where the eventual surface (ACT-R base-level activation
> weighting, persisted `call` edges) is **not yet available**, it is marked
> **🚧 roadmap** — do not wire against it yet. What is documented without that mark works
> today and is covered by tests and the multi-repo benchmark.

---

## What this is

litectx is a local search + memory layer for coding agents, in one **SQLite** file —
`import`-able, running **in your process**: no daemon, no service, no network, no telemetry, no
LLM inside. (The one opt-in exception is `litectx ui`, a search page you start by hand that listens on 127.0.0.1 only while it runs.) It does three jobs, each returning addresses rather than text dumps:

- **"What breaks if I change this?"** — `impact()`: called-by/calling, blast radius, and a
  risk bucket (code only; tree-sitter + ripgrep, no LSP). See *Public API → impact*.
- **"Where in the docs is this decided?"** — `recall()` returns doc sections (and code chunks)
  as `file:lines`; `get()` fetches one. Matching is word-gated, with an optional re-rank by
  meaning. See *Public API → recall* and the measured result under *Gotchas*.
- **"What did we learn last time?"** — `remember()` / `recall()` facts and episodes across
  sessions, found by meaning when embeddings are on; `promotions` flags candidates, a human
  confirms. See *Public API → remember*.

Content enters two ways — **`index()`** reads a repository (code + markdown) from disk, and
**`remember()`** writes knowledge that isn't a file. The views read **one** graph built by a
single `index()` pass — `impact()` is computed on demand and never re-extracts, so a symbol you
surface with `recall()` is the same node `impact()` assesses (pinned by
`test/composing.test.js`).

**The entry path decides the available kinds:** files via `index()` →
`code`/`doc` (by extension — you cannot index a file *as* a fact; distilling a
doc into facts is your extraction, then `remember`). Direct writes via
`remember()` → `fact`/`episode`/`doc`. `doc` is the one kind both produce.
`index()` is **never mandatory** — a litectx used only as a fact/episode store
(no repo, no `index()` call) is a fully supported mode.

## What litectx is and is not

- **Is:** a lite, local-first, in-process memory over your code, docs, and written
  knowledge (facts/episodes), exposing ranked recall, a called-by/calling impact
  view, and a `remember`/`forget` write path. The graph is the substrate and is
  intended to be public API.
- **Is not:** a language server, a vector database, a hosted service, an agent
  framework, or a token-budget/guardrail layer. It has **no LSP tier — ever**
  (see *What's NOT in litectx*). Curation, thresholds, prompt assembly, and budget
  policy belong to the caller, not here.

## Status — what's shipped today

| Capability | State |
|---|---|
| Incremental, git-aware indexing into SQLite (code + md) | ✅ shipped |
| First-class `kind` / `format` per document | ✅ shipped |
| Ranked **recall** over FTS5 (BM25) — code at file grain, md **one row per heading section** (0.34.0) | ✅ shipped |
| Symbol-level `nodes` substrate (tree-sitter: TS/JS/Python + md sections) | ✅ shipped (slice 2) |
| **Kind-scoped recall** (code-over-md fix: kinds never share a ranking) + code-aware body | ✅ shipped (slice 3) |
| **Import edges** + 1-hop **spreading** recall (BM25 + additive boost, w=0.3) | ✅ shipped (slice 4) |
| **Git activity** metadata per hit (`git: { commits, lastCommit }`; grounding, not scored) | ✅ shipped (slice 4) |
| **impact** view (`impact(symbol)`: called-by/calling → risk bucket + complexity, on-demand) | ✅ shipped (slice 5a + 5b barrel/alias resolution) |
| `calls` edges (symbol blast radius) — computed on demand, not persisted (§7.1) | ✅ shipped (slice 5a; `type='call'` row stays reserved for a future persist optimization) |
| Anti-false-isolation for TS aliases / barrels (§7.2) | ✅ shipped (slice 5b — renamed barrel/path-alias re-exports resolved) |
| `getNode` / `related` graph accessors (R-G1/R-G2: describe a node + walk its `import` edges) | ✅ shipped (v0.9.0; API-only) |
| **Embeddings** (semantic tier) | ✅ shipped (slice 6). **ON by default on the CLI + MCP** (`--no-embeddings` for the BM25-only base); the raw `LiteCtx` lib default stays `embeddings: false` (explicit opt-in). `@huggingface/transformers` is an *optional **peer** dep* (**not** auto-installed — `npm i @huggingface/transformers` to enable; graceful BM25 fallback if absent). Near-essential for memory (paraphrase 0.000→0.574); +~0.2 MRR on natural-language code recall. Per-query ~0.7s first load / ~6ms warm (not the mis-borrowed "15–19s") |
| **Write path** — `remember`/`forget` for `fact`/`episode`/direct `doc`; provenance (`by`); recall audit log; `reviewCandidates` HITL query | ✅ shipped (slice 7) |
| **Stemmed fact/episode recall** (porter — inflection-tolerant; doc/code stay keyword-exact by measurement) | ✅ shipped (slice 7b) |
| **Chunk-granular recall** (`hit.chunk` — the matching function/section inside the file) + `log: false` | ✅ shipped (slice 8) |
| **`get(id)` body access** — fetch any item's full text by id (written memory verbatim, files from disk) | ✅ shipped (slice 9) |
| **`get(path, {startLine, endLine})`** — fetch ONE chunk (code + its docstring), not the whole file (md: also an exact run of adjacent sections); content-hash gated, throws `StalePointerError` on drift | ✅ shipped (v0.29.1) |
| **Index self-heals on upgrade** — the index is stamped with the litectx source that built it; a mismatch forces a re-chunk (file rows only; written memory survives) | ✅ shipped (v0.29.1) |
| **`recall(q, {body:true})`** — inline each hit's content (verbatim memory / localized chunk / whole-file fallback); off by default | ✅ shipped (v0.10.0 — RT-3) |
| **`remember(id, text, {meta})`** — sealed opaque-metadata passthrough; verbatim round-trip via `get`/`recall`, never tokenized/searched/scored | ✅ shipped (v0.10.0 — RT-3) |
| **`liteCtxAsStore(lc)`** — mount litectx as a host `Store` (`{store,search,get,delete}`); drop-in for a substring-scan backend, ranked recall | ✅ shipped (v0.10.0 — RT-3) |
| **`compress(node, {level})`** — rank-tiered render (R-C7): `verbatim` / `signature` (header + doc, body elided) / `drop`; tree-sitter signature extraction, ~82% bytes saved with the doc kept | ✅ shipped (library API only, like `stash`/`peek`) |
| **`await assemble(units, ctx)`** — RT-1 budget-fit a neutral transcript to a token budget: recency-anchored, `pinned`/`atomic` invariants, `dropped[]`-with-handle, cache-stable order; a would-be-dropped `code`/`doc` unit is recovered as its `compress()` signature (COMPRESS tier) | ✅ shipped (FIT + COMPRESS; SELECT POC-killed; async) |
| **`await trim(units, policy)`** — R-C5 transcript-truncation: evict old turns by SIZE (`maxTokens`, delegates to `assemble`) or COUNT (`keepLastN`); returns the `harvest` worklist (dropped units, content intact) for harvest-before-evict | ✅ shipped (thin verb; `pinned`/`atomic`-safe; API-only) |
| **MCP server** (`litectx-mcp` bin — stdio, client-spawned, all public operations) + CLI write parity (`remember`/`forget`/`--embeddings`/`--no-log`) | ✅ shipped (slice 10) |
| **KNN union** — embeddings-tier paraphrase recall for `fact`/`episode` (cosine nominates, not just re-ranks) | ✅ shipped (slice 11 — bench: para 0.000→0.574, exact/morph held) |
| **`recentActivity()`** — "what was I working on": witnessed chunk-edits, recency-windowed, isolated from recall | ✅ shipped (slice 5a — access-log tier, view #3) |
| **`recentMemory()`** — recall's empty-FTS-match recency sibling: newest rows by time, scope-fenced. **Doc axis** (default) + **memory axis** (`kind:'fact'|'episode'`, ordered `occurredAt`/`createdAt`) | ✅ shipped (M3 doc → M4 R3 memory — separate verb so recency never pollutes recall ranking) |
| **`count({scope, kind})`** — per-tenant memory count by kind (`/memory`, `/docs`), tenant-fenced + expiry-aware, additive across axes | ✅ shipped (multis M4 O1) |
| **`cosine` on recall hits** — raw query↔hit semantic similarity surfaced on `fact`/`episode` hits (embeddings tier); the KNN cosine litectx already computes, unblessed (aggregate-separable, no per-query threshold — R-S8) | ✅ shipped (multis M13 — no re-embed to read the semantic score) |
| **`scoped(t).forget({id})`** — tenant-fenced delete-by-key: drop one row / one id's segments for that owner only; foreign id → `0` (structural owner-qualified-key fence; delete-side mirror of the `(scope,id)` upsert) | ✅ shipped (multis M14 — retires the scoped-get-then-blind-delete bridge) |
| **`await enumerate({kind, scope, offset, limit, body})`** — exhaustive, rank-free, scope-fenced paginated walk of one memory kind (`fact`/`episode`): the structural opposite of `recall` (FTS-gated/ranked/capped → misses the tail). For batch "count / all of them" (bareagent RLM `scan`). **API-only**, no embedder | ✅ shipped (bareagent RLM scan — gapless union, rowid-ordered, no recall-log) |
| **`promotionCandidates()`** — episode promotion ladder: hot agent episodes → distil to facts; 30-day rolling window + auto-prune | ✅ shipped (slice 5b — access-log tier, view #4) |
| **Scope model** (`owner`/`session` config) — `fact` owner-scoped, `episode` owner+session; recall filters BM25 + KNN; opt-in, host-threaded identity | ✅ shipped (Isolate §4.4 — gate #1: own-run episodes buried 5/6 BM25, 9/10 emb without it) |
| **Write-gate emitter** (`writeGate`/`writeAudit` config; `toWriteAction`/`WriteAudit`/`WriteDeniedError` exports) — `remember()` emits a gate-able `memory.write` action + checks it before commit; deny blocks the write; `writeAudit` records a JSONL line per write **standalone (gate-independent)**; litectx states source + shape flag, never the content verdict | ✅ shipped (CE-PRD §10.1 — opt-in; POC 13/13 on the real bareguard `Gate`; gate demand-gated, no producer for `memory.inject`; audit usable now without a gate) |
| **contextgraph** (`observe`/`ContextGraph` exports; `trace` config; `PRIMITIVE`/`VERBS_BY_PRIMITIVE` taxonomy) — wrap a `LiteCtx` and every CE verb call is recorded into `ctx.trace`: a pipeline graph (`.json()` + agent-readable `.mermaid()`). The CE-**pipeline** view over the same data — sibling to `codegraph`'s content view (`getNode`/`related`/`impact`) | ✅ shipped (observability primitive; SVG + interactive renders in `examples/contextgraph`; setup in `docs/product/graphs.md`) |
| Base-level **activation** as a recall *re-rank* (edit→search score) | ⊘ dropped (POC-falsified repo-dependent — the edit signal lives in `recentActivity`, never in ranking) |
| **Trust columns** on written-memory hits (`provenance`/`use`/`occurredAt`; surfaced, not scored) | ✅ shipped (slice 5c — access-log tier, view #2) |
| Trust/stability as a recall *tie-breaker* (use/churn/provenance → search order) | ⊘ dropped (POC-falsified — no-ops on exact ties, pollutes on any band, and buries fresh/better matches; trust ships as columns, ranking stays pure relevance — slice 5c) |
| **Claude Code integration** (optional, `integrations/claude/`) — LSP-free pre-edit `impact()` hook + SessionStart index-warmer; generic MCP server documented for any client | ✅ shipped (v0.4.0; opt-in, nothing in the library depends on it) |

> `recall` ranks by **BM25 + 1-hop additive import-spreading**, kind-scoped (a hit imported by /
> importing a strong hit is lifted, never taxed). This is the v1 default and the robust ceiling for
> graph-only recall — validated ≥ baseline on four repos (aurora/gitdone/aurora-mixed/multis);
> pushing the weight higher overfits one repo and sinks another, so further recall gains come from
> the deferred semantic/access-log tiers, not more graph tuning. `calls` edges are NOT used for
> recall (they don't help; Step-0 POC) — they're reserved for the impact view. Base-level (git-seeded)
> activation was tested and **does not earn ranking weight without a real access log**
> (POC: repo-dependent) — so git activity ships as *grounding metadata*, not a score. (The future
> access-log tier boosts what you actually *retrieve and use* — an "access" — which is distinct
> from git *edits* and from merely *appearing* in results; the latter would be degenerate feedback.)

## Minimal usage

```js
import { LiteCtx } from "litectx";

const ctx = new LiteCtx({ root: "/path/to/repo" });
await ctx.index();                                    // incremental, git-aware
const hits = await ctx.recall("where do we validate the auth token?", { kind: "code" });
// hits: [{ path, kind, format, score, keyword, git }, ...]  (score: the value the list is ordered by, higher = more relevant, comparable within one list only; keyword: true = matched the keyword (FTS) index (incl. id/path tokens; stemmed forms for fact/episode), false = added by meaning only; git: activity, not scored)

// memory that isn't a file (slice 7): facts / episodes / runtime docs
await ctx.remember("fact:auth-uses-jwt", "Auth is JWT, verified in middleware.", { kind: "fact", by: "human" });
const facts = await ctx.recall("jwt auth", { kind: "fact" });
// fact/episode hits also carry provenance/use/occurredAt — surfaced for you to weigh, never scored
// (+ cosine, the raw semantic similarity, when the embeddings tier is on)
ctx.get("fact:auth-uses-jwt")?.text;                  // the body itself (recall returns ranked pointers)
ctx.forget("fact:auth-uses-jwt");                     // by key; or forget({ by: "agent" }) in bulk
ctx.close();
```

`index()`, `recall()`, and `remember()` are **async** (`index` parses with a WASM grammar
runtime; `recall`/`remember` embed when the tier is on). `get()`, `forget()`,
`reviewCandidates()`, `size()`, and `close()` are synchronous.

## All options — `LiteCtxConfig`

Passed to `new LiteCtx(config)`. Only `root` is required.

| Option | Type | Default | What it does |
|---|---|---|---|
| `root` | `string` | — (required) | Repository root to index. Throws if omitted. |
| `include` | `string[]` | `[".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx", ".py", ".pyi", ".md"]` | File extensions to index. Routing is by **extension only** — content is never sniffed. |
| `pathspecs` | `string[]` | unset | Optional git pathspecs to scope the index, e.g. `["app/**/*.js"]`. Applied via `git ls-files`. |
| `childRepos` | `boolean` | `false` | `root` is a **folder of git repos**, not a repo itself: `index()` reads the tracked files (`git ls-files`) of every repo **one level down**, paths prefixed `<repo>/` (e.g. `rwxmap/README.md`). Untracked files, loose files at `root`, non-repo directories and repos nested deeper are never read. A pathspec whose first segment is a repo name scopes to that repo (`rwxmap/src`); any other pathspec applies to every repo. Git grounding follows the prefix. A leading `./` on a pathspec is ignored; routing looks only at the first `/` segment, so `:`-magic pathspecs (`:(glob)…`, `:!x`) are not parsed and go to every repo verbatim, and a spec whose first segment equals a repo name is routed to that repo only. **Not treated as repos:** hidden-named folders (`.dotfiles`), folders named like a noise dir (`node_modules`, `dist`, `build`, `coverage`, `.venv`, `__pycache__`, `.litectx`) and symlinked directories (a symlink to a repo would index it twice) — rename the folder to index it. A repo whose `git ls-files` fails (corrupt index, broken `.git`) is listed in `IndexResult.skipped` (`{repo, error}`), its previously indexed files are **kept** (never reported `removed`), and that pass does not stamp the index. In this mode `impact()` runs ripgrep over the whole `root`, so it also sweeps untracked data (over-count — the safe direction), and tsconfig path aliases are read only from `<root>/tsconfig.json`, so per-repo aliases are not seen. The default `dbPath` is still `<root>/.litectx/index.db`. Git is run with `-c core.fsmonitor=false`, so a repo's own `.git/config` cannot make indexing execute a program. |
| `dbPath` | `string` | `<root>/.litectx/index.db` | SQLite file path. Use `":memory:"` for an ephemeral in-process index. The file and its parent dir are created on the **first write** (`index()`, `remember()`, `ingest()`, `stash()`), not by `new LiteCtx`: until then every read answers as an empty store (`recall` → `[]`, `get` → `null`, `count` → `0`) and creates nothing, and a connection opened earlier picks the file up once someone else creates it. |
| `embeddings` | `boolean` | `false` | Enable the opt-in **semantic tier**: `index()` embeds each file, `remember()` embeds the text, `recall()` fuses cosine into the ranking — and for `fact`/`episode` also *nominates* the nearest stored vectors into the pool (KNN union: paraphrase recall). Requires the optional peer dep `@huggingface/transformers` (`npm i @huggingface/transformers`). Off → the deterministic BM25 + spreading core, no model loaded. |
| `embedWeight` | `number` | `1.0` | Semantic fusion weight (higher = more semantic). POC-tuned default; held-out-validated, no overfitting cliff. |
| `embedModel` | `string` | `Xenova/all-MiniLM-L6-v2` | transformers.js model id for the tier. |
| `embedder` | `{ embed(text): Promise<Float32Array> }` | built-in | Advanced/testing — inject a custom embedding provider, bypassing the built-in model loading. |
| `owner` | `string` | unset (`null` = global) | **Scope key — the actor.** Scopes durable `fact`s (and tags `episode`s) to an actor in a shared store. Unset = unscoped: `recall` is owner-blind (sees & writes everything). Set it (a multi-tenant / shared-db host resolves it host-side — git email, OS user) and `recall` returns **own + global** facts only, never another actor's. This binds the owner **once on the instance** (one actor per `LiteCtx`); to fence many tenants from **one shared instance**, leave `owner` unset and pass a per-call `scope` (or bind `ctx.scoped(tenant)`) on `recall`/`remember`/`reviewCandidates`/`promotionCandidates` — `scope` → the per-call `mem_scope.owner` (multis M4). `code`/`doc` are never owner-scoped. |
| `session` | `string` | unset (`null` = durable) | **Scope key — the run.** Scopes volatile `episode`s to one run. Unset = unscoped: `recall` sees all sessions' episodes. Set it (a host running concurrent agents threads a run id) and a run's own episodes aren't **buried by more-relevant other sessions** (the measured failure — recency is not a ranking term). `fact`s ignore it (always cross-session). |
| `episodeWindowDays` | `number` | `30` | **Episode retention window (days).** The rolling window an `episode` stays both **retained** and **promote-eligible**: on each episode write, episodes older than this self-prune (anything that mattered was already distilled into a durable `fact`, which never prunes), and the same window floors `promotionCandidates`. One knob bounds the agent scratchpad — no count cap. ⚠ **Not a free hygiene dial — it is coupled to the promotion ladder:** a window shorter than an episode's promote-and-prove time can prune it (and drop it below the promotion floor) *before* it reaches the threshold, so it never promotes. Shorten for data-minimization, lengthen to retain older episodes longer (the set grows); `30` is the safe default that leaves room to promote-and-prove. Rejected at construction if not a positive finite number. `fact`s are durable and unaffected. |
| `strictScope` | `boolean` | `false` | **Fail-closed multi-tenant mode for the per-upload axes.** Off (default) = legacy: a missing/`null` `scope` means "see everything" (right for single-tenant, a footgun on a shared store). On = a missing scope on `recall` (`doc` **or** `fact`/`episode`), `get`, `ingest`, `remember`, `forget`, `reviewCandidates`, or `promotionCandidates` **throws** instead of returning/writing/deleting every tenant's rows. The only ways to act become an explicit tenant `scope` (`scope ∪ global`) or **`GLOBAL`** (the shared tier). Covers the **doc/blob axis** (per-upload `scope`) **and the memory axis** (`fact`/`episode`, where `scope` → the per-call `mem_scope.owner`; multis M4) — only `code` (repo-global) is untouched. Pairs with `ctx.scoped(scope)` (below): the flag makes the base methods safe, the view makes the safe path the only path. |
| `writeGate` | `{ check(action): Promise<{outcome,…}> }` | unset (no gate) | **Write-gate hook (§10.1).** When set, `remember()` emits a `memory.write` action and `await`s `writeGate.check(action)` **before** persisting; a `deny` outcome throws `WriteDeniedError` and the write does not commit (`allow`/`ask` proceed). Duck-typed — bareguard's `Gate` when embedded, any `.check`-shaped object standalone; litectx is not coupled to a gate version. Unset = byte-identical to a plain write. **With bareguard ≥ 0.40, put `"memory.write"` in the Gate's `tools.allowlist`** — an unset allowlist asks, and with no `humanChannel` that is a deny, so every `remember()` throws `WriteDeniedError`. |
| `writeAudit` | `WriteAudit` | unset | **Standalone audit sink** — records one JSONL decision line per `remember()`. Fires whether or not a `writeGate` is wired: with a gate it logs the gate's decision; **without one it logs a synthetic `allow` (`reason: "no-gate"`)**, so a sink alone gives a complete write paper-trail. The sink (`opts.sink`) defaults to an in-memory `this.lines` array — the host wires a file/db writer. Ships **no** secret patterns: a host-supplied `redact(action)` scrubs (the §6 line — secret patterns are content judgment, the host's to supply). |
| `trace` | `boolean` | `false` | **contextgraph (observability).** When true, the instance is returned wrapped in `observe()` — every CE verb call is recorded into `ctx.trace` (a `ContextGraph`; `.json()` / `.mermaid()`). `ctx.tap(verb, fn)` folds in free-function verbs (`assemble`/`compress`/`summaryWindow`). Off = the bare instance, no proxy, zero overhead. Setup: `docs/product/graphs.md`. |

There is **one** config object and no global state. No environment variables, no
config files — the adopter passes everything in.

> **Scope (§4.4) is opt-in and host-threaded.** Both keys default to unset, so the base behavior is
> byte-identical to an unscoped store: a missing scope reads as global/durable/visible. litectx **stores
> and filters** by these keys; it never resolves identity itself (no `git config` / OS calls in the
> constructor) — the host owns identity, either binding `owner`/`session` on the instance **or** threading
> a per-call `scope` (multis M4) for a single shared instance. The owner fence is a tri-state
> `(:memSeeAll = 1 OR owner IS NULL OR (:memOwner IS NOT NULL AND owner = :memOwner))` (seeAll = every
> owner; else own ∪ global; `GLOBAL` = shared tier only) plus the session predicate `(:sid IS NULL OR
> session IS NULL OR session = :sid)` — on **both** the BM25 and the embeddings/KNN paths, **and** the
> `reviewCandidates`/`promotionCandidates` ladder. `memOwner`/`memSeeAll` come from the per-call `scope`,
> falling back to the instance owner when none is passed (legacy = byte-identical). Scope lives in a
> non-FTS sibling table (`mem_scope`) so adding it needed no migration of existing data.

> **Doc-axis scope is a *separate* per-upload axis** from `owner`/`session`. Uploaded docs/blobs
> (`ingest`, `remember({kind:'doc'})`) carry a per-row `scope` string (a chat/customer id) in a
> `doc_scope` sidecar — passed per call, not bound to the instance. A *set* doc `scope` reads
> `scope ∪ NULL-global` (own uploads + the shared KB, never another scope). The danger is the
> **default**: with `strictScope` **off**, a missing doc `scope` reads/writes *every* tenant's rows
> (the single-tenant legacy default). On a shared store this is a footgun — turn on **`strictScope`**
> to make a missing scope **throw** (read *and* write), and use **`GLOBAL`** / **`ctx.scoped(scope)`**
> for the deliberate paths. `GLOBAL` is a read/write **sentinel, never a stored value** (it maps to
> `doc_scope.scope IS NULL`), so it needs no migration and leaves the `scope ∪ NULL` union intact.

## Public API

### `new LiteCtx(config)` → `LiteCtx`
Constructs an instance. An existing SQLite store is opened; a missing one is
created (file and `dbPath` parent directory) on the first write, not here.

### `await ctx.index(opts?)` → `Promise<IndexResult>`
Builds or **incrementally refreshes** the index over `root`.

- `opts.force?: boolean` — full rebuild (drop + reindex everything).
- `opts.paths?: string[]` — git pathspecs scoping this pass. A scoped pass
  **never deletes** files outside its scope — including when combined with
  `force`, which re-chunks the scoped files in place without touching the rest.
- `opts.yield?: boolean` (default `false`) — **cooperatively release the event
  loop** between per-file parses. `index()` is async but its work is synchronous
  CPU (tree-sitter chunking, SQLite upserts), so a large or `force` pass otherwise
  holds the host loop for its full duration — a co-hosted timer/socket cannot fire.
  With `yield: true` the host **breathes between files** (via `setImmediate`); the
  stored index is **byte-identical** (only *when* the CPU runs changes). It does not
  parallelise: a single file's parse and the one atomic `applyChanges` transaction
  stay uninterrupted, so a sub-second residual block remains. For **full** isolation,
  run the instance in your own worker thread instead.
- `opts.signal?: AbortSignal` — **cancel a long pass.** Checked between files while
  chunking and between embeds. Aborting before the index commit writes nothing; the
  commit is one atomic transaction and is never cut (the exception is a cold build,
  which commits in batches — see **Cold builds commit in batches** below: a cancel
  keeps the batches already committed). With embeddings on, vectors are
  written **file by file after** that commit, so an abort (or a crash) mid-embed keeps
  the complete keyword index and every vector already written, and the next `index()`
  embeds only the files still without one. An aborted pass **resolves** (not throws)
  with `aborted: true`. **Vectors lag the keyword index:** after the atomic commit a
  file is searchable by keyword (BM25) only until its vector is written, so during a
  `force` or stale-stamp rebuild recall has no meaning re-rank for the whole embed
  phase, and a file edited mid-pass stays keyword-only until the next pass (a vector
  computed from superseded content is dropped, never written). Once the pass finishes
  uninterrupted the final index is byte-identical to a single-transaction build.
- **Cold builds commit in batches.** A whole-index pass with no file-indexed rows to
  protect (a first build, or resuming a cancelled one) commits every ~500 files, so a
  concurrent reader (another connection to the same db) sees results fill in instead of
  nothing until the end. A rebuild over an **existing** index stays one atomic
  transaction (readers keep the old index until the new one lands), and a
  `paths`-scoped pass never batches. The batch size is an internal constant, not an
  option. A batched build stores the *negated* stamp until its last batch lands, so
  cancelling it keeps the committed batches and the next `index()` finishes the
  remainder incrementally instead of restarting; the finished index equals an
  unbatched one.
- `opts.onProgress?: ({ done, total }) => void` — **progress.** Called once with
  `done: 0`, then after each file is chunked. `total` is the number of files this pass
  will (re)index (a warm pass with nothing changed reports `0` of `0`). Covers the
  keyword pass, not the embeddings backfill.
- Default (no opts): re-reads only files whose content changed (fast skip on
  `(mtime, size)`, `content_hash` as the arbiter) and drops files that disappeared.

`IndexResult`:
```ts
{ files: number,      // total documents after the pass
  added: number,      // newly indexed
  updated: number,    // re-indexed (content changed)
  removed: number,    // dropped (no longer present)
  unchanged: number,  // skipped (mtime/size or content unchanged)
  skipped: { repo: string, error: string }[], // childRepos only: repos whose `git ls-files` failed this pass; their indexed files are KEPT (never `removed`) and the pass does not stamp the index; [] otherwise
  aborted: boolean,   // true when opts.signal stopped the pass early
  embedded: number,   // vectors written this pass (0 with embeddings off)
  embedPending: number } // files/sections still without a vector (0 unless aborted or the embedder was unavailable)
```

#### Self-healing across a litectx upgrade

An index goes stale for a second reason nothing above catches: **litectx itself changed.** The chunker
decides where a chunk *starts* — and `(mtime, size)` cannot see that a newer chunker would have drawn
that boundary somewhere else. So an index built by an old litectx keeps serving the old boundaries
forever, silently, even after you upgrade the package.

So every index is **stamped** with a fingerprint of the litectx source that built it, and `index()`
**rebuilds automatically when the stamp doesn't match**. In practice:

| situation | cost |
|---|---|
| first index of a repo | full build (unchanged from before) |
| first `index()` after upgrading litectx | one full re-chunk |
| every other pass | incremental — a no-op is ~6 ms |

The rebuild clears **file-sourced rows only**. Written memory (`remember`, `ingest`, `stash`) is not
re-derivable from any file and survives it, exactly as it survives `force`.

A **`paths`-scoped pass never triggers the rebuild** — clearing the index inside one would delete files
the caller never mentioned, and a scoped pass never deletes outside its scope. Instead it **re-chunks
the files it does cover**, so a scoped caller still converges file by file, and it does **not** write
the stamp: only a pass over the whole index can vouch for the whole index. (So a consumer that *only*
ever indexes scoped subsets heals incrementally, on the files it touches, and its stamp stays stale
until it runs one full `index()`.)

The stamp is a **hash of litectx's own source**, not the package version — most releases don't touch
indexing, and stamping the version would force a needless re-chunk on every patch. It is stored in
SQLite's built-in `PRAGMA user_version`, so it costs no table and no migration; a pre-stamp index reads
as `0`, which never matches, so **the indexes already in the wild self-heal on their next pass**.
It over-triggers slightly (a change to an unrelated module also moves it) — the safe direction: an
unnecessary rebuild costs seconds, a skipped one serves wrong chunk boundaries indefinitely.

### `await ctx.recall(query, opts?)` → `Promise<Hit[] | Record<kind, Hit[]>>`
Ranked recall over the index, **scoped by memory `kind`**. **Async** (since slice 6 — the
embeddings tier embeds the query at call time; with embeddings off the work is synchronous,
just wrapped in a resolved promise, no model touched). `await` it.

**Kinds never share a ranking.** Each kind is FTS-gated and ranked only against its own
kind, in a separate query — so prose volume can never bury code (no weights, no md
penalty). Within a kind, ranking is **BM25 + 1-hop additive import-spreading** (a hit
adjacent to a strong hit in the import graph is lifted; spreading never crosses kinds and
is a no-op for kinds without edges, e.g. `doc`). With the **embeddings tier on**, a wider
BM25-gated pool is additionally re-ranked by semantic cosine (`norm(dual) + embedWeight·norm(cosine)`)
— the gate bounds the cosine work to the candidate pool, never the corpus. For the **written
kinds** (`fact`/`episode`) the tier goes one step further (slice 11): up to 8 stored vectors
nearest the query are **unioned into the pool as nominees**, so a paraphrase sharing *no* words
with a fact can still reach it — nominees enter at the pool's score floor and rank on cosine
alone, so lexical hits keep their head start. `code`/`doc` stay strictly gate-then-rerank. The
return shape follows the `kind` argument:

| call | mode | returns | default `n` |
|---|---|---|---|
| `recall(q, { kind: "code" })` | single kind | flat `Hit[]` | `10` |
| `recall(q, { kind: ["code","fact"] })` | multiple | grouped `{ code:[…], fact:[…] }` | `5` each |
| `recall(q)` | omitted → all `KINDS` | grouped `{ code:[…], doc:[…], fact:[…], episode:[…] }` | `5` each |

- `opts.kind?: string | string[]` — one kind (flat list) or several (grouped). Omitted →
  grouped over **all four** known kinds (the safe CLI/agent default; never a flattened
  ranking). A kind with no content returns an empty array — honest, not an error.
- `opts.n?: number` — max hits **per kind**; raise to dig deeper. No hard cap, no
  pagination (a larger `n` is a larger context — your budget to manage).
- `opts.pathPrefixes?: string[]` — keep only `code`/`doc` hits under these folders (whole path segments: `"rwx"` never matches `rwxlite/`; trailing `/` stripped; `[]`/unset = no fence). Applied before the cut, so a folder's hits rank among themselves however many other folders match — use it to search one repo of a `childRepos` index. Ignored for `fact`/`episode`. API-only (not on the CLI or MCP).
- `opts.body?: boolean` (default `false`) — inline each hit's content as `hit.body`. Off by
  default: recall returns **pointers**, not payloads. Opt in to skip the follow-up `get()`s when
  mounting litectx as a memory store or feeding an assembler. Written memory comes back **verbatim**;
  a file hit returns its **localized chunk** (the indexed text that ranked — drift-free), or the
  whole file when nothing localized; `null` when the file is gone or the id is unknown. A **blob hit**
  (a byte-exact upload, R3) has no text body — `body` is `null`; fetch its bytes with `get(id).bytes`.
- `opts.scope?: string | typeof GLOBAL` — **fence per-tenant rows** to this scope. Spans BOTH per-upload
  axes: direct **doc/blob** rows (multis M3 R2) **and** **`fact`/`episode`** memory (multis M4 — `scope` →
  the per-call `mem_scope.owner`, so one shared instance fences memory per tenant). A tenant string returns
  `scope ∪ null-global` and **nothing from another tenant** — a chat sees its own uploads + facts + the
  global tier, never another chat's. `GLOBAL` returns **only** the shared tier. Unset = the instance owner's
  view (sees everything on an ownerless instance; backward-compatible) — **unless `strictScope` is on**,
  where an omitted scope on a doc- **or** memory-touching recall **throws** (a forgotten scope must be a loud
  error, not a silent all-tenant read). Only `code`/file rows are repo-global, never fenced; a `code`-only
  recall never requires a scope, strict or not. **Expired rows (`expiresAt`, set at `ingest`) are always
  excluded**, scope or not — a recall never returns a stale upload. **Fencing recall is only half of
  isolation** — pass the same `scope` to `get` too (ids are guessable); see `get`'s tenant-isolation note.
  The leak-proof pattern is `ctx.scoped(scope)`, which now fences every kind from a single instance.
- No usable query terms → `[]` (single kind) or all-empty groups.
- `opts.log?: boolean` (default `true`) — set `false` to skip the recall audit log. The log
  is a **demand signal**: queries from dashboards, CI checks, batch tooling, or a read-only
  db open aren't real demand and shouldn't pollute it.
- **Side effect (unless `log: false`):** every hit returned is appended to the **recall
  audit log** (slice 7) — the trail behind `reviewCandidates` and the future access-log
  activation tier. Each row records the hit's chunk symbol, so the future edit-bind can
  join "recalled" and "edited" at the same grain. Ranking is unaffected.

`Hit`:
```ts
{ path: string,    // repo-relative file path — or, for written memory, the caller's `id` key
  kind: string,    // "code" | "doc" | "fact" | "episode"
  format: string,  // "ts" | "js" | "py" | "md" | "text" | ...
  score: number,   // the value the list is ordered by: BM25 + import-spreading (+ embedWeight × cosine with embeddings on), each scaled per query; higher = more relevant; comparable within one list only
  keyword: boolean, // true = matched the keyword (FTS) index; false = added by meaning only (KNN nominee, embeddings on, fact/episode)
  git: { commits: number, lastCommit: number|null } | null,  // activity metadata; null = no history
  chunk: { symbol: string|null, nodeType: string,            // the best-matching chunk INSIDE the
           startLine: number, endLine: number } | null,      // hit — a function pointer, not just a file
  // written-memory grounding (slice 5c) — present on fact/episode hits, absent on indexed files:
  provenance?: "human" | "agent",  // validation status (signed-off vs the agent's own assertion)
  use?: number,                    // recall-demand count ('recall' rows only); a fresh memory reads 0
  occurredAt?: number|null,        // episode timestamp (epoch ms); null for facts
  cosine?: number,                 // raw query↔hit semantic similarity in [-1,1] (fact/episode + embeddings
                                   // tier only; absent otherwise) — the KNN cosine, surfaced verbatim
  body?: string | null,            // the hit's content — ONLY when called with { body: true } (see above)
  meta?: Record<string, unknown> } // opaque caller metadata (RT-3), verbatim; written memory only
```
> `keyword` tells a word match from a meaning-only hit: `true` = the hit matched the keyword (FTS) index
> (id/path tokens count, and fact/episode match stemmed forms: "refunded" matches "refund"); `false` = a KNN nominee added by meaning alone. Use `keyword`,
> **not `score > 0`** — `score` is the fused ordering value, so a meaning-only nominee scores > 0 too.
> BM25-only mode: always `true`.
>
> `score` is scaled per query, so it carries no absolute strength: a lone hit always scores 1, and with BM25 only
> the list's weakest hit scores 0 — never filter on `score` to decide whether something matched.
>
> `git` is **grounding, not scored** — file-level commit count + last-commit unix-time (seconds),
> from one `git log` pass at index time (with `childRepos`, only for the repos that have a changed file; the rest keep their stored values). It never affects ranking; `null` means no commit history
> (a non-git tree, or a tracked-but-uncommitted file).
>
> `provenance` / `use` / `occurredAt` (slice 5c) are the **written-memory analog of `git` — surfaced,
> never scored.** Ranking stays pure relevance; these columns are for the *caller* to weigh. Two
> deliberate non-signals: `provenance` is a **validation** axis, not quality (an `agent` fact may be
> perfectly true, awaiting human review — it is not "worse" than a `human` one), and `use: 0` marks a
> fresh memory, **not** a demerit. Ranking on either would be a who-said-it / popularity prior, which
> the access-log POCs falsified (a trust/use tie-break can't reorder safely and buries better-matching
> or fresh answers). They're absent on indexed-file hits — a file is not a claim awaiting validation.
>
> `cosine` (fact/episode hits, embeddings tier only) is the **raw query↔hit semantic similarity** in
> `[-1,1]` — the very KNN cosine litectx already computes to rank, surfaced verbatim so you don't
> re-embed to get it. It is **unlike `score`**: `score` is the per-query-scaled blend that orders the list (BM25 + spreading,
> plus `embedWeight` × cosine with embeddings on), whereas `cosine` is the raw, unscaled semantic value. It is **an unblessed signal, not a verdict**: it
> separates related from unrelated *in aggregate*, but has **no reliable per-query threshold** (a real
> paraphrase and an unrelated note can share a cosine band — the R-S8 finding), so a fixed cut will
> mis-classify at the margin. Use it to *rank* or as a *conservative* pre-filter you own the risk of;
> don't treat a number as proof two notes mean the same thing. Absent in BM25-only mode and on
> `code`/`doc` hits (where the query shares identifiers with its answer, so cosine is a gated re-rank
> signal, not a surfaced score).
> `chunk` is **chunk-granular recall**: the function / method / md-section inside the file that
> best carries your query terms (0-based inclusive lines). It **localizes, never reorders** —
> **code** ranking stays file-level and bench-identical (for indexed **md** the row is already one heading
> section, so `chunk` is that section's own range — see "Markdown sections" below). The most *specific* match wins: a class that
> merely contains the matching method never shadows it, and an arrow or function expression (anonymous
> or bound to a name) is labeled with its nearest declared container; with none, it shows its bound name. A symbol's chunk now **includes its own leading doc-comment**
> (JS/TS JSDoc / `//` immediately above the def; Python's docstring is in-body so already inside) —
> two payoffs: a query phrased in a function's *documentation* localizes to that function (not the
> file preamble where the comment would orphan), **and `recall({ body: true })` returns the docstring
> *with* the code**, so a one-shot reader gets the symbol's contract without a second fetch (no need to
> go grab the docstring separately). Caveat: a doc-comment separated from the def by a **blank line**
> is treated as the file's, not the symbol's, and localizes to the preamble instead.
> `null` when nothing localizes: written memory has no chunks
> (the row IS the unit), and a match carried only by the filename names none.
> `body` rides only when you pass `{ body: true }` (see the option above); `meta` is the **sealed
> opaque metadata** (RT-3) a caller attached via `remember({ meta })` — returned verbatim but stored
> in no FTS table, so it is **never tokenized, searched, or scored** (a term that lives only in `meta`
> can't make the memory recallable). Both are written-memory concerns, absent on indexed files.
> 🚧 The richer roadmap shape (`{ id, signals: { bm25, activation, ... } }`)
> is not shipped yet.

### `ctx.get(id, opts?)` → `Item | null`
**Body access** (slice 9) — the read counterpart to `recall`: recall returns ranked
*pointers* (paths/ids), `get` returns the *thing itself*. Synchronous (no embedder
involved). Any id works:

- a **written-memory id** (`"fact:auth-uses-jwt"`) → the text **verbatim as remembered**
  (the FTS body is a processed searchable surface, never the deliverable);
- an **indexed file's repo-relative path** (`"src/auth.js"`) → the file **read fresh from
  disk** — the index stores the searchable surface, not a copy of your files, so you always
  see the current content (`text: null` only when the file has vanished since the last
  `index()`; the next pass sweeps the row).
- a **blob id** (a byte-exact upload, R3) → its **original bytes** in `bytes` (round-trips
  byte-identical), with `text: null`.

```ts
Item = {
  id: string,                        // the written id, or the repo-relative path
  kind: string,                      // "code" | "doc" | "fact" | "episode"
  format: string,                    // "ts" | "js" | "py" | "md" | "text" | "csv" | "xlsx" | ...
  source: "file" | "direct",         // indexed from disk vs written via remember()/ingest()
  provenance: "human"|"agent"|null,  // written memory only; null for files
  occurredAt: number | null,         // episode timestamp (epoch ms)
  text: string | null,               // the full body; null for a blob (bytes hold the payload)
  bytes: Buffer | null,              // a byte-exact upload's original bytes (R3); null otherwise
  meta: Record<string, unknown>|null,// opaque caller metadata, verbatim; null for files / none
}
```

#### Fetching ONE chunk — `get(path, { startLine, endLine })`

A recall hit points at a **symbol**, not a file. Pass that hit's `chunk.startLine` / `chunk.endLine`
back to `get` and `text` is **that chunk's body alone** — the answer the pointer promised, without
dragging its whole file through context. Since a chunk starts at its **doc-comment**, this is how you
get code *and* its docstring in one bounded read.

```js
const [hit] = await ctx.recall("keywords", { kind: "code", n: 1 });
// hit.chunk → { symbol: "keywords", nodeType: "function_declaration", startLine: 64, endLine: 71 }

ctx.get(hit.path, { startLine: hit.chunk.startLine, endLine: hit.chunk.endLine });
//  →  261 bytes: the JSDoc + the 7-line function
ctx.get(hit.path);
//  → 3474 bytes: the whole file
```

The line numbers are a **handle you hand back, never a range you compute**. They mean nothing except
against the file the index actually saw.

Which is why the fetch is **gated on the file's content hash**. If the file changed since it was
indexed, those line numbers now describe *different code* — slicing by them would return another
symbol's body, silently and with no error. So a drifted file throws **`StalePointerError`** instead of
guessing. When the hash matches, the indexed chunk and the live file are identical by construction, so
the stored body is served verbatim (no re-parse, ~0.6 ms).

Recover by re-running `index()` (a no-op pass is ~6 ms) and re-`recall`ing for a fresh pointer:

```js
import { StalePointerError } from "litectx";

try {
  item = ctx.get(path, { startLine, endLine });
} catch (e) {
  if (!(e instanceof StalePointerError)) throw e;
  await ctx.index();                       // the file moved on; re-chunk it
  [hit] = await ctx.recall(q, { kind: "code", n: 1 });   // fresh pointer
}
```

> **Why not `get(path, { symbol })`?** Because a symbol is not a reliable anchor and the failure is
> silent. Names are **duplicated** (`recall` is defined on both `LiteCtx` and `ScopedView`; a Python
> method and a module function routinely share a name), they are **renamed** by the very edits this
> guards against, and roughly **40% of chunks have no symbol at all** (arrow callbacks, `test(...)`
> blocks, preambles). A name-keyed lookup returns the *first* match — the wrong body, no error. Lines
> plus the hash address every chunk in every language, exactly once.

A line range matching **no chunk** returns `null` — never a silent fallback to the whole file, which
would reintroduce the bloat invisibly. One extension, markdown only: a range that is an **exact run of
2+ adjacent whole sections** (the first starts at `startLine`, the last ends at `endLine`, each starts on
the line after the previous ends) is served as those section bodies joined with `\n` — same hash gate,
one `fetch` logged. A partial edge or a gap still returns `null`; code ranges must still equal a single
chunk (code chunks nest — a class contains its methods). Written memory is stored whole and has no chunks, so asking it
for a range also returns `null`. Both `startLine` and `endLine` are required together.

`recall({ body: true })` serves bodies from the same gate: a hit whose file has drifted comes back with
**`body: null`** rather than the pre-edit text (it nulls the one hit instead of throwing, so a single
stale file can't blow up a whole result set). The hit itself still ranks — a drifted file is withheld,
not hidden.

> **Line bases differ between the API and the CLI, deliberately.** The library and the MCP `get` tool
> are **0-based** — they exchange raw `ChunkRef`s, machine to machine. The CLI's `--lines` is
> **1-based**, because it must match what `litectx recall` *prints* (`→ keywords:65-72`), so you can
> copy a range straight off the terminal. Same chunk, two audiences:
>
> ```sh
> litectx recall keywords --kind code -n 1     # → keywords:65-72
> litectx get src/tokenize.js --lines 65-72    # 1-based, exactly as printed
> ```
> ```js
> ctx.get("src/tokenize.js", { startLine: 64, endLine: 71 });   // 0-based, as ChunkRef carries it
> ```
>
> Get it wrong and nothing silently widens to the whole file — the CLI refuses, and points you back at
> where a valid range comes from:
>
> ```
> litectx: no chunk at 64-71 in 'src/tokenize.js' — copy the range exactly as `litectx recall`
> printed it (`→ symbol:6-10`); it is a chunk boundary, not any span of lines
> ```

Unknown id → `null`. An **expired** upload (`expiresAt` past — multis M3 R5) also returns `null`,
exactly as recall hides it. On the (pathological) collision of a written id with a real file
path, the written row wins — namespace your ids (`"fact:…"`) and it never comes up.

- `opts.log?: boolean` (default `true`) — each `get` appends an `action: 'fetch'` row to
  the audit log. A fetch is a **tagged weak signal, not demand**: you fetch what recall
  just returned, so counting fetches as demand would double-count every retrieval (the
  fetch-toll). `recallCount`/`reviewCandidates` read `action: 'recall'` rows only; nothing
  scores the fetch tag, and its one reader is `promotionCandidates` (episodes), which counts a fetch only
  as the second half of a recall→fetch cycle, never as demand on its own. Set
  `log: false` for non-demand consumers, same as `recall`.
- `opts.scope?: string | typeof GLOBAL` (multis M3 R2 / M4) — **fences the direct handle**, the same way
  `recall({ scope })` fences discovery, on **both** per-tenant axes: a `get` for a `doc`/blob tagged with a
  *different* `doc_scope.scope`, **or** a `fact`/`episode` owned by a *different* `mem_scope.owner` (multis
  M4), returns `null`. A global (null-scope/null-owner) row stays visible to every tenant; `GLOBAL` fetches
  **only** the shared tier (a tenant row reads as `null`). This closes the by-id leak on the memory axis too
  — fencing `recall` without `get` is only half the boundary (a guessed/known id must not cross tenants).
  Only `code`/file rows have no sidecar and are never fenced. Omit it and a `get` on the **doc/blob axis**
  is **unfenced by id** (a guessed `doc` id can cross `doc_scope`) — **unless `strictScope` is on**, where
  a **bare `get(id)` throws** (pass a tenant `scope` or `GLOBAL`). On the **memory axis** (`fact`/`episode`)
  a bare `get(id)` is fenced **by construction** (multis M4 W4): a tenant row is stored under an owner-
  qualified key, so a bare ownerless `get` can only reach a *global* row (or, on a single-tenant instance
  with an `owner` set at construction, that instance's own rows) — it can never reach another tenant's
  fact/episode even by a guessed id. Pass `{ scope }` to fetch a specific tenant's row.

> **Tenant isolation needs BOTH (R2).** `recall({ scope })` fences *search*, but ids can be
> guessed (a derived id slugs the filename), so a customer-reachable `get` must pass the requesting
> scope too — `get(id, { scope })` is what makes "one customer never sees another's" hold for a
> *known* id, not only a searched one. **Consumer obligations:** on any customer-/LLM-reachable path,
> (1) **always pass the requesting `scope`** to *both* `recall` and `get`, (2) **never expose a bare
> `get(id)`** (it is an unfenced capability fetch by design), and (3) **namespace ids per scope**
> (e.g. `"chat-42:report"`) as cheap defense-in-depth so handles aren't cross-scope guessable. The
> mechanism is litectx's; wiring the scope through on every call is the host's. **The leak-proof way to
> meet (1)+(2): `ctx.scoped(scope)`** (below) — a handle with no per-call `scope` to forget, ideally on
> a `strictScope: true` instance so the base methods fail closed behind it.
>
> **Egress trust.** `get` returns blob bytes **verbatim** (untrusted uploaded content). litectx never
> parses them, so the *store* is safe, but the *host* must treat retrieved bytes as untrusted on the
> way out — serve with `Content-Disposition: attachment`, never inline-render an uploaded HTML/SVG.

### `ctx.scoped(scope)` → `ScopedView`
A **scope-bound view** (multis M3 fail-closed ask; extended to memory in M4) — a per-tenant handle over a
single shared instance. `ctx.scoped("chat-42")` returns a handle whose `recall` / `get` / `ingest` /
`remember` / `recentMemory` / `count` / `enumerate` / `reviewCandidates` / `promotionCandidates` carry that scope **automatically**,
so "forgot to pass a scope" becomes a non-existent code path (there is no per-call `scope` to omit). One
bound tenant string now fences **every fenceable kind** — doc/blob uploads (via `doc_scope`) **and**
`fact`/`episode` memory (via the per-call `mem_scope.owner`, M4) — so a single `LiteCtx` is a complete
multi-tenant store. This is the blessed multi-tenant pattern: pair it with `strictScope: true` and the leak
class is structurally impossible — the flag makes the *base* methods fail closed, the view makes the *safe*
path the only one a call site touches.

- `scope: string | typeof GLOBAL` — the bound scope (a tenant id, or `GLOBAL` for a shared-tier/KB view).
- The bound scope is **final**: any `scope` passed in a call's `opts` is ignored.
- A bad bind (no scope / `null` / a non-string non-`GLOBAL`) **throws at creation** — a scope-bound view
  with no scope is the very footgun this closes, so it can't be constructed. (Throws even when
  `strictScope` is off — the view's own invariant.)
- Returns a `ScopedView` exposing `recall`, `get`, `ingest`, `remember`, `forget`, `recentMemory`,
  `count`, `enumerate`, `reviewCandidates`, `promotionCandidates` with the same signatures **minus** `opts.scope`.
  `forget()` / `forget({ kind })` deletes only the bound tenant's `fact`+`episode` memory; `forget({ id })`
  / `forget({ idPrefix })` delete one of its rows **by key**, tenant-fenced (a foreign id → `0`). Without `kind`,
  `forget({ id })` deletes BOTH the fact and the doc with that id in the tenant (pass `kind` to hit one).
  `impact`/`index`/`recent` are not on the view (they're the repo-global code/edit axes, never tenant-fenced).

```js
import { LiteCtx, GLOBAL } from "litectx";
const ctx = new LiteCtx({ root, dbPath, strictScope: true }); // base methods fail closed
const chat = ctx.scoped(`chat-${chatId}`);                    // bind once
await chat.ingest(buf, { filename });                          // writes are scoped — nothing to forget
const hits = await chat.recall("invoice total", { kind: "doc" }); // reads scope ∪ global, never another chat
await chat.remember(`fact:${id}`, "prefers metric units", { kind: "fact" }); // memory fenced too (M4)
const facts = await chat.recall("units preference", { kind: "fact" });        // this chat's facts ∪ global
const kb = ctx.scoped(GLOBAL);                                 // a deliberate shared-tier view
await kb.ingest(policyPdf, { filename: "refund-policy.pdf" }); // publish to the KB, explicitly
```

### `await ctx.impact(symbol, opts?)` → `Promise<Impact | null>`
The **impact** view (§7): *if I change this symbol, what's the blast radius and how risky?*
**Computed on demand, not persisted** — callees by a tree-sitter walk of the symbol's body,
callers by an `rg -w` sweep confirmed with tree-sitter. No LSP, ever. Returns `null` when the
symbol isn't defined in the index or in a file changed or added since (impact answers for *your* symbols; see *What counts as a
definition* below). A member call inside a same-named bound function (`const save = () => api.save()`)
is still counted. Async (it shells `rg`).
**Throws `RipgrepMissingError` (`.code = "RIPGREP_MISSING"`, exported) when `rg` is not on `PATH`** —
the caller sweep can't run, and a silent 0-caller result would be a §7.2 false isolation (the one
dangerous error), so `impact()` refuses rather than under-count. `recall()`/`index()`/`get()` don't
use `rg` and are unaffected.

The sweep covers every indexed file: hidden directories (`.github/scripts/`) and tracked files that
`.gitignore` matches (`git add -f`) included; untracked ignored files (`node_modules`, build output) are not.
Outside a git repo `node_modules` is skipped too. If the sweep's output is too large to hold, `impact()`
still answers from what it got and adds a `caller sweep output was truncated` hedge (counts are a floor).

**`opts.file`** (repo-relative path; CLI `--file <path>`, MCP `file`) picks ONE definition when several
share the name: `defs`, `callees` and `complexity` then describe only the def in that file (`null` if
there is none). Callers and mentions stay **name-based** — never dropped, since under-count is the
dangerous direction — so the other same-name defs are named in a hedge (`1 other definition(s) named X
(b.js) — some callers may be theirs`). Without `file`, several defs also get a hedge naming them.

```ts
Impact = {
  symbol: string,
  defs: { path: string, startLine: number, endLine: number }[],  // every definition (over-count: all)
  refCount: number,     // max(confirmed, codeMentions) — the over-count-safe blast radius
  confirmed: number,    // tree-sitter-confirmed external call sites
  mentions: number,     // external `rg -w` word occurrences, all of them
  codeMentions: number, // mentions minus comments, docstrings, string text and prose files (the safety floor)
  risk: "low" | "medium" | "high",   // bucket on refCount: ≤2 / 3–10 / 11+
  complexity: number,   // cyclomatic-ish decision-point count (max over defs)
  callers: { path: string, line: number, symbol: string | null, alias?: string }[],  // confirmed call sites (incl. bare `@decorator` applications; `alias` set when reached under another name)
  importedBy: string[], // repo-relative files that import it (called or not; see below); never the def file; sorted
  callees: string[],    // intra-repo names this symbol calls (externals dropped)
  hedges: string[],     // §7.2 safety caveats — see below
}
```

**The safety model (§7.2) is the whole point.** Over-count is safe (over-cautious); under-count is
dangerous (a false "isolated → safe" breaks hidden consumers). So:
- `refCount` is `max(confirmed, codeMentions)` — the **looser** signal wins, never the smaller one.
  **Risk counts code only.** Comments (bar JSDoc types, below), docstrings, plain string text, and mentions in prose files
  (`.md`, `.markdown`, `.rst`, `.txt`) are reported in `mentions` but not counted. Inside a string, the
  name counts when the whole literal is the name (`x["name"]`, event names), when it is joined into a
  path (`mock.patch("pkg.mod.name")`, `"pkg.mod:name"`, `"#name"`) or written as a call
  (`onclick="name()"`); in prose, and in a static `import` / `export … from` file specifier, it does not.
  A Python forward-reference annotation that names it (`"list[Foo]"`, `"Foo | None"`) counts too.
  An inline `require()` / `import()` specifier counts, as an import (`app.use(require("./auth"))`), unless the
  same assignment already writes the name on its left side (`const auth = require("./auth")`,
  `const { auth } = …`, `const { auth: a } = …`, `auth = …`: the line counts once). A specifier that only
  contains the name (`require("lodash/get")` for `get`) still counts. So does
  anything that could not be classified: past the 300-file confirm cap, unreadable, unparsable, or a
  file type with no parser (`.vue`, `.svelte`, `.html` … from a custom `include`).
  Resolution is by **name only** (no receiver typing — that's the LSP we don't have), so a common
  method name reads as higher-risk. That is intended: cautious, not precise (calibration borrowed
  from aurora's `lsp_tool`, thresholds ≤2/3–10/11+).
- **"isolated / low-risk" is never silent.** When `refCount` is 0 or all mentions are unconfirmed,
  `hedges` explains why — an unconfirmed code mention is *counted, not dropped* ("unresolved ≠ absent"),
  a symbol with only comment/docs mentions says `no code references; N mention(s) only in comments/docs
  (not counted: …) — review candidate, NOT a confirmed isolation`,
  and an exported/public name is flagged for invisible external consumers. A clean isolation verdict
  is never returned; it's always a hedged *review candidate*.
- **Unconfirmed mentions say what they are.** When code mentions are counted but not confirmed as calls,
  one hedge breaks them down by syntax kind — e.g. `8 mention(s) couldn't be confirmed as calls:
  5 passed as a value, 3 string key — counted, not dropped (§7.2); plus 4 import/export mention(s), also
  counted (not counted: 40 in comments/strings, 8 in docs (.md))`. When import / export lines are the only
  ones, it reads `4 import/export mention(s), not calls — counted in the risk`. A name inside a JSDoc
  `{…}` type (`@param {Store}`, `{import("./x.js").Foo}`) is a `type reference` and counted; JSDoc prose
  and `{@link …}` stay comments. It also fires when other callers *were* confirmed (so a risk
  bucket raised by callbacks, imports or string keys is explainable), but stays quiet when the only
  extras are comments/strings/docs. CommonJS `module.exports = { a }` / `exports.a = a` lines and
  `export default a` count as `export`. JS/TS `new Foo()` counts as a confirmed call of `Foo` (like
  `Foo()`). When every code mention was confirmed, what was left out is still said in one short line:
  `(not counted: 6 in comments/strings)`.
- **`importedBy` also reads the import graph.** Besides files whose mention is an import (incl. via a
  barrel alias), it lists files with an import edge to a def file that mention the symbol at all, or that
  take the module whole (`import * as ns`, `const m = require(…)`, a default import of a default
  export). It does not change the risk. Python files that import a module and never write the name are
  not listed.
- **A JSX render is a call** (`.tsx` / `.jsx` / JSX in `.js`). `<Widget />`, `<Widget>…</Widget>` and
  `<ui.Widget />` are confirmed calls of `Widget`; the `</Widget>` closing tag is not counted again. A
  lowercase plain tag (`<div>`, `<button>`) is an HTML element, never a confirmed call.
- **A file that fails to parse is named.** If tree-sitter cannot parse a candidate file during the
  confirm pass, one hedge lists it (`1 file(s) couldn't be parsed (a.js) — their mentions are counted
  but calls not confirmed`). Those mentions all stay counted.
- **Calls under another name are followed** (slice 5b). Counted as confirmed callers, tagged with
  `caller.alias` and explained by a hedge:
  - a renamed import: `import { f as g }`, `from m import f as g`, `const { f: g } = require()`,
    `const g = require("m").f`, `const g = (await import("m")).f` (whatever `m` resolves to; over-count is the safe direction), including inside a same-named wrapper;
  - a default import, or a whole `require()`, of the default export under any name;
  - an export-side rename: `export { f as g }`, `export default f`, `module.exports = f`,
    `export { f as g } from "./impl"` (barrels, also chained and via `export *`), a Python
    `from .impl import f as public` in a package `__init__`, and `ns.g()` on the module object.
    These need the consumer's specifier to resolve to the file (relative, tsconfig `paths`, or a
    Python module path), so an unrelated `default` or same-named export is not miscredited.

  Only direct calls of the new name are confirmed (a renamed binding passed as a callback is not), and
  bare workspace-package specifiers do not resolve for the export-side cases.
- **Delegation inside a same-named def counts.** `self._db.close()` inside `close`, `this.inner.run()`
  inside `run`, `super().hook()` inside `hook` are callers. Self-recursion (`x()`, `this.x()`, `self.x()`) is
  not. Any other receiver counts, so some tree recursion (`n.next.walk()`) is over-counted.
- **Callers inside callbacks** are attributed to the nearest named function around them.
- **A constructor is called through its class.** For `__init__`, `__new__` or `constructor` of a class, a
  hedge says to run impact on the class and names it (and replaces the review-candidate hedge when nothing
  else refers to it).
- **Markdown headings are not definitions.** A section titled like a symbol never appears under `defs`.
- **A stale index does not drop callers.** Files changed since the last `index()` are re-chunked in
  memory (nothing is written) so definition line ranges match the disk, and a new function is found; a
  hedge says `index is stale for <file> — definitions read from disk; run index` (for a file git does
  not track, which indexing never takes: `not tracked by git: <file> — definitions read from disk;
  only git-tracked files are indexed (new file: git add, then run index; ignored files, submodules and nested repos stay unindexed)`). Files not in the index
  (written since, or untracked) that mention the name are searched too, also when it is already defined
  elsewhere, so a second definition is not missed.
  While a cold build is running or was cut short (Ctrl+C / crash), `hedges[0]` says the index is
  incomplete and caller counts may be under-counted — run `index()` to finish it.

### `ctx.getNode(id)` → `GraphNode | null`
The **graph substrate** (R-G1): describe one node's *structure* — the counterpart to `get`, which
returns its *body*. The graph is first-class public API; recall and impact are views over it, and so
is the example code-map (`examples/graph-view/`). **Kind-agnostic** — an indexed file's repo-relative
path returns a file node (its symbols as `chunks` + exact import-edge counts); a written-memory id
returns a zero-chunk, zero-edge node. Edge counts are over the **persisted `import` graph (exact)** —
call relationships are `impact()`'s on-demand job, never persisted as edges. Sync; `null` if unknown.

```ts
GraphNode = {
  id: string, kind: string, format: string,
  source: "file" | "direct",
  provenance?: "human" | "agent",        // written memory only
  git: { commits, lastCommit } | null,   // file activity (grounding, not scored); null for written memory
  chunks: { symbol: string|null, nodeType: string, startLine: number, endLine: number }[],  // [] for written memory
  edges: { imports: number, importedBy: number },  // EXACT persisted import-edge counts
}
```

### `ctx.related(id, opts?)` → `{ items: RelatedNode[], truncated: boolean }`
The **graph navigator** (R-G2): walk the persisted edge graph from `id`. BFS over `opts.edge` edges
(`"import"` is the only persisted type today — `call`/blast is `impact()`). `opts.dir`: `"out"` = what
`id` imports, `"in"` = what imports it, `"both"` = the neighbourhood (default). `opts.hops` = BFS depth
(default 1, **hard-capped at 3**; `truncated` flags when a larger request was clamped). Deduped,
nearest-hop-wins, excludes the seed. `edge` is a **generic type** so future non-code edges
(`derived_from`/`supersedes`) slot in unchanged once a producer emits them. Sync.

```ts
RelatedNode = { id: string, kind: string|null, format: string|null, hops: number, via: "out"|"in" }
```
Invariant: `getNode(id).edges.imports === related(id,{dir:"out",hops:1}).items.length` (and
`importedBy` ↔ `dir:"in"`). The exact import graph is the *map*; `impact()` is the fuzzy risk *readout*
laid over it — never drawn as edges (so a probabilistic signal can't masquerade as precise structure).

### `await ctx.remember(id, text, opts?)` → `Promise<void>`
Write one **directly-authored memory** — knowledge that isn't a file (slice 7). The write
counterpart to `index()`. **Tenant-fenced upsert by `(scope, id)`** (multis M4 W4): writing the
same id again **under the same scope** replaces the content in place (one row, the latest — a
restated fact never piles up); the **same id under a *different* scope is a separate row**, so one
tenant can never overwrite another's memory by id. The supersede key is `(scope, id)` — detecting
"same subject, new value" is your job; litectx guarantees the keyed, fenced upsert. The `id` is your
handle for forget — namespace it (`"fact:auth-uses-jwt"`, `"faq:refunds"`, `"ep:2026-06-09-deploy"`);
it appears as the hit's `path` in recall (the public id — internally a tenant row is keyed by an
owner-qualified key, but that prefix never surfaces and the id round-trips back through `get`).

- `opts.kind?: "fact" | "episode" | "doc"` — default `"fact"`.
  - **`fact`** — a durable, decontextualized assertion ("we use JWT"). No timestamp.
  - **`episode`** — a time-stamped event ("deploy rolled back on …"). `occurredAt` applies.
  - **`doc`** — a prose passage handed to you at runtime (an FAQ/KB entry with no file).
  - `code` is rejected — code enters via `index()` only.
- `opts.by?: "human" | "agent"` — **provenance** (who asserted it), default `"agent"`.
  The trust axis: human-asserted is durable/high-trust; agent-asserted is tentative until
  promoted (see `reviewCandidates`). Stored now; trust-*weighted ranking* is 🚧 roadmap.
- `opts.occurredAt?: number` — episode timestamp, epoch **ms**; defaults to write-time.
  Ignored for facts/docs (a durable assertion has no constitutive "when").
- `opts.format?: string` — defaults to `"md"` for docs, `"text"` otherwise. Metadata only
  for direct writes (nothing is chunked or parsed).
- `opts.meta?: Record<string, unknown>` — an **opaque caller dict** (RT-3), stored verbatim and
  returned untouched by `get`/`recall` (as `.meta`). It lives in **no FTS table** — never tokenized,
  searched, or scored — so it's the sealed passthrough that lets litectx stand in as a generic
  key-value memory store (see `liteCtxAsStore`). Keep it to **small structured tags** (`{ sessionId,
  tag, author }`); park large payloads in `stash`, not here. Re-`remember`ing without `meta` clears
  any prior meta (the latest write wins, like the text).
- `opts.injectionRisk?: "low" | "medium" | "high"` — an **optional guardrails shape flag** forwarded
  to a wired `writeGate` action. litectx core never computes it (the §6 line — content judgment is the
  guardrails tier's / gate's job); it only passes through what a caller sets. Ignored when no `writeGate`.
- `opts.expiresAt?: number` — **doc-axis only.** A retention timestamp here applies to a `kind:"doc"`
  row (same as `ingest`'s `expiresAt`); on a **`fact`/`episode` it is ignored** — the memory axis has
  **no per-row TTL** (episodes self-prune on a 30-day rolling window, facts are durable until `forget`).
  So don't set a fact "expiry" expecting it to lapse; model expiry as content + an explicit `forget`.

**Write-gate (§10.1, opt-in via `writeGate` config).** When a `writeGate` is wired, `remember()` first
builds a gate-able action `{ type: "memory.write", kind, provenance: by, text, id, meta?, injectionRisk? }`
(via the exported `toWriteAction`) and `await`s `writeGate.check(action)` **before any side effect**. A
`deny` outcome throws `WriteDeniedError` (carrying `.id` + `.decision`) and **nothing persists** — a denied
write is a true no-op (no embedding computed, no episode prune, no row written); `allow`/`ask` proceed to
the write. litectx states the **source** (`provenance`) + an optional `injectionRisk` flag; the gate
renders deny/ask — litectx never makes the content verdict. Default (no `writeGate`) is unchanged.

**bareguard ≥ 0.40 has closed defaults.** A Gate built without `tools.allowlist` asks on every
action (rule `tools.allowlist.unset`), and an ask with no `humanChannel` is a deny — so every
`remember()` throws `WriteDeniedError`. Allowlist the action type:
`new Gate({ tools: { allowlist: ["memory.write"] }, … })`.

**Audit is decoupled from the gate.** A `writeAudit` records one decision line per `remember()` whenever
it is set — gate or not. With a gate it logs the gate's decision (and `deny` still blocks); **without a
gate every write is logged as a synthetic `allow` with `reason: "no-gate"`**, so you get a complete
write paper-trail from a sink alone (no need to stand up a permissive gate). Host `redact` scrubs in both
cases. This makes `WriteAudit` usable as the standalone paper-trail its name implies.

```js
import { LiteCtx, WriteAudit } from "litectx";
import fs from "node:fs";

const lc = new LiteCtx({
  root,
  writeAudit: new WriteAudit({
    sink:   (line)   => fs.appendFileSync("memory-audit.jsonl", JSON.stringify(line) + "\n"), // default: in-memory `audit.lines`
    redact: (action) => ({ ...action, text: scrub(action.text) }),  // litectx ships NO patterns — you supply them
  }),
  // writeGate: someGate,   // OPTIONAL — add only for deny/ask (e.g. bareguard); the audit works without it
});
// every remember() now appends one JSONL line — AND so does every liteCtxAsStore(lc).store(),
// since the adapter writes through remember() (below). Wire the sink once on `lc`; consumers stay transparent.
```

Content is stored **whole** — one searchable unit, no tree-sitter/section chunking. You
control granularity by how you split before writing (ten atomic facts beat one blob).
With the embeddings tier on, `remember` embeds the text at write time (hence async).

Written memory **coexists with the index in one store and survives every `index()`
pass** — structurally: `index()` reconciles deletions only against files it has itself
indexed, and written rows are never in that set. This includes `index({ force: true })`:
a force pass clears and re-reads **file-sourced data only** — written memory, its raw
text/embeddings, and the audit log are never touched (nothing about them is re-derivable
from disk).

### `await ctx.ingest(buffer, opts?)` → `Promise<{ id, kind: "doc", format, mode: "chunked" | "blob", chunks }>`
Ingest an **uploaded file** (bytes + filename) — the third ingest path, distinct from `index()` (sweeps a
disk root) and `remember()` (stores text whole, unchunked). Built for the **chat-upload flow**: bytes in, no
on-disk file needed. Routed by **filename extension**:

- **md / pdf / docx / eml → chunkable** (`mode: "chunked"`). Converted to markdown, split into segments, each
  stored as its own `source='direct'` doc row, so `recall(query, { kind: "doc", body: true })` surfaces the
  matching passage:
  - **md** → segmented directly (headings → the markdown chunker, one section per segment; flat → packed).
  - **PDF** (`pdfjs-dist`) → flat text (lossy: reading order best-effort, tables degrade, **scanned/image-only
    PDFs are not OCR'd** — clear "no extractable text"). With no headings/blank lines, paragraphs are
    **reconstructed from the vertical gap between lines**, then packed — **whole paragraphs only** — under
    ~800 chars. A **paragraph or word is never split or truncated**; the lone exception is a single paragraph
    longer than the cap, which rides whole. This text-layer extraction is **deliberately not ML-grade** — the
    output feeds a recall index (BM25/embeddings key off terms, not layout), so heavyweight layout/table/OCR
    fidelity buys nothing here and would cost the lean, offline base install. **For complex-layout PDFs**
    (multi-column, dense tables, scanned pages), run your own converter — e.g. an ML extractor like
    [MinerU](https://github.com/opendatalab/MinerU) or [markitdown](https://github.com/microsoft/markitdown) —
    in your pipeline and `ingest()` the resulting markdown with a `.md` filename. Heavy extraction lives at the
    consumer's edge; litectx owns chunking + recall, not document fidelity.
  - **DOCX** (`mammoth.convertToMarkdown`) → markdown that **keeps heading structure**; one section per segment.
  - **txt / text / log / csv** → **already plaintext** (no parser, no peer dep). Packed into passage-sized
    segments — **blank-line paragraphs where present, else individual lines** (line-oriented logs/CSV) — under
    ~800 chars, same whole-paragraph/line packing (never split or truncated). **No heading semantics**: a
    leading `#` in a `.log`/`.txt` is literal text, never a section. CSV is chunked as **raw text** (a columnar
    parse is out of scope). `format` is `"txt"|"log"|"csv"` (`"text"`→`"txt"`).
  - Rows carry **`format` under `kind: "doc"`**, rank alongside file `md` docs, and
    **survive every `index()` pass** (they're `direct`). Segments are stored `"<id>#0"`, `"<id>#1"`, ….
- **everything else** (xlsx / xml / **code** / binary) → **stored BYTE-EXACT as a blob** (`mode: "blob"`,
  `chunks: 0`). The bytes are kept verbatim (a SQLite `BLOB` — round-trips byte-identical, including non-UTF8);
  only the **filename** is indexed for recall, the body is **never parsed or chunked**, and `get(id)` returns
  the **original bytes** (`item.bytes`, with `item.text === null`). litectx is the single durable store — keep
  no parallel file store. Want body-search for those types? Convert and send `md`/`pdf`/`docx` — opt-in, never forced.

`opts`:
- `filename?: string` — drives extension routing (`"manual.pdf"` → chunkable pdf; `"notes.txt"` → chunkable text; `"q3.xlsx"` → blob). Also derives the `id`.
- `format?: string` — explicit override when the filename is absent/misleading (`"pdf"`, `"csv"`, …).
- `id?: string` — stable **base id** (else derived from the filename, e.g. `"doc:manual"`). **Re-ingesting the
  same `id` is an upsert** — prior segments **and** any prior blob are dropped first (no orphans, even across a
  chunked↔blob switch).
- `scope?: string` — **per-upload recall scope** (e.g. a chat id). A `recall({ scope })` returns `scope ∪
  null-global` and **nothing from another scope** (one customer's uploads fenced from another's; the global,
  unscoped knowledge base stays visible from any scope). Unset = **global** (default; backward-compatible).
- `expiresAt?: number` — **retention** (epoch ms). Once past, the row is **excluded from `recall`/`get`** and
  its storage (bytes and all) is reclaimed by `purge()`. Unset = **keep forever** (default). The consumer
  computes the TTL/policy; litectx honors it.
- `meta?: Record<string, unknown>` — opaque passthrough (e.g. `{ chat: "c-42" }`), attached to every segment/blob.
- `maxSize?: number` (default **10 MB**, also caps a blob), `maxPages?: number` (**2000**), `parseTimeoutMs?:
  number` (**30 s**) — the **untrusted-input bounds** (§ below).

**Untrusted input is bounded; failures are clear and write nothing.** Oversized / over-page / corrupt /
encrypted / no-text inputs throw a **specific** error and leave the index intact (never a crash, never a
garbage row). `maxSize` and `maxPages` are deterministic caps; `parseTimeoutMs` is a **per-page** wall-clock
budget checked between pages (it bounds a many-page document — a single pathological page is bounded by
`maxSize`/`maxPages`, since JS can't preempt synchronous CPU work without a worker thread). PDF JS execution
and `eval` are disabled (`isEvalSupported: false`, scripting/XFA off — mitigating the pdf.js font-path RCE
class), and DOCX XML is parsed without external-entity resolution (no XXE file-read / SSRF). A **blob is never
parsed**, so it carries none of these parser risks — only the `maxSize` cap.

> **Deploying with fully-untrusted uploads (e.g. a public chat).** Two residual limits are inherent to
> in-process parsing, so handle them at the call site: (1) `maxSize` bounds the **input** bytes, not the
> **decompressed** size — a 10 MB zip/PDF stream can inflate far larger in memory (a decompression bomb), so
> keep `maxSize` conservative and run the host under a memory limit; (2) a CPU-bound parse **cannot be
> interrupted** by `parseTimeoutMs`, so a malicious single-page document can block the event loop — for
> hostile input, call `ingest` inside a **worker thread** (or subprocess) you can terminate. These
> are deployment choices litectx can't make for you; the in-library bounds are the floor, not the ceiling.

**Optional peer deps, lazy-loaded.** `pdfjs-dist` and `mammoth` are **optional** (like the embeddings tier):
`npm i litectx` stays lean and offline-capable, and neither is imported until the **first** chunkable
(`pdf`/`docx`) ingest — a blob or md ingest needs neither. If a parser is missing, the call throws a helpful
`npm i pdfjs-dist` / `npm i mammoth` message. `mammoth` must be 1.13.0 or later (older versions have GHSA-fp33-4hh4-xjj5, a crafted DOCX that freezes the process). **Scope vs. owner:** `scope` (this method, per-upload) is a
distinct axis from the instance `owner`/`session` (which scope `fact`/`episode`). Code/file rows are always
global on the `scope` axis.

> **`writeGate` screens the chunkable path only; blob writes are not gated.** A wired gate runs per
> segment on md/pdf/docx (via `remember`), but a **blob bypasses it** — by design, not oversight. The gate
> judges searchable *text* for injection-risk; blob bytes are opaque and never reach an LLM (the one path
> that turns a blob into context is converting + re-ingesting as md/pdf/docx, which *is* gated). Screen
> uploads at the call site (size/type/AV), keep the egress-trust rule above, and don't assume `writeGate`
> covers blobs.

```js
// chat-upload flow: bytes in (no file on disk), fenced to a chat, kept 90 days
const { id, format, mode, chunks } = await ctx.ingest(uploadBuffer, {
  filename: "acme-manual.pdf",
  scope: "chat-42",
  expiresAt: Date.now() + 90 * 86_400_000,
  meta: { chat: "c-42" },
});
// → { id: "doc:acme-manual", kind: "doc", format: "pdf", mode: "chunked", chunks: 7 }
const hits = await ctx.recall("how do I reset the device", { kind: "doc", body: true, scope: "chat-42" });

// a spreadsheet upload: stored byte-exact, found by name, fetched back verbatim
await ctx.ingest(xlsxBuffer, { filename: "q3-sales.xlsx", scope: "chat-42" });
const [hit] = await ctx.recall("q3 sales", { kind: "doc", scope: "chat-42" });
const file = ctx.get(hit.path); // → { ..., format: "xlsx", text: null, bytes: <Buffer, byte-exact> }
```

### `ctx.purge(opts?)` → `number`
Reclaim **expired** uploads (the retention sweep's mechanism — the consumer owns the *schedule*, litectx owns
the *delete*). Every direct doc/blob row whose `expiresAt <= now` (`opts.now`, default `Date.now()`) is deleted
and its storage — including byte-exact blob bytes — freed, leaving no orphans. Returns the count reclaimed.
Note `recall`/`get` already **exclude** expired rows the instant they expire, so `purge()` is storage
reclamation, not a correctness gate. Only rows with a non-null, elapsed `expiresAt` are touched.

### `ctx.forget(idOrQuery)` → `number`
Delete directly-written memory. Returns the number of rows removed.

- `forget("fact:auth-uses-jwt")` — drop one item by key.
- `forget({ id })` / `forget({ idPrefix })` — **precise** by-key deletes on the object form. `id` ==
  the string form (one row); `idPrefix` drops a base id **and all its `<base>#<n>` segments** (the
  clean-re-ingest handle for a multi-segment `ingest` doc) — `#`-anchored, so `forget({ idPrefix:
  "kb:guide" })` spares a sibling `kb:guidebook`. Explicit by-key targets: **not** subject to the
  `strictScope` throw (that guards omission-based blind wipes, not by-id deletes). Ids are guessable —
  a shared-store host should namespace them. (Does **not** combine with `scope` — see below.)
- `forget({ kind: "fact", by: "agent" })` — **owner-blind bulk invalidation** by query: every
  agent-asserted fact, **across every tenant**. At least one of `kind` / `by` is required — `forget({})`
  throws, enforced at both the public wrapper and the store layer, so an empty selector can never wipe
  all memory. (Owner-blind by design — only safe on a single-tenant instance.)
- `forget({ scope, kind? })` — **tenant-fenced** (multis M4): deletes **only that owner's** `fact` +
  `episode` rows (optionally one `kind`) — the delete-side mirror of the `recall` owner fence. A tenant
  string → `mem_scope.owner = scope`; **`GLOBAL`** → the shared tier (`owner IS NULL`) **only**, never a
  tenant's rows (a tenant forget is the stricter `owner = scope`, *not* the read fence's `owner ∪ global`
  — else it would wipe the shared memory for everyone). A bare/`kind` tenant wipe is memory-only: the tenant's `doc`/blob
  uploads, other tenants' rows, and the stash are untouched. Prefer the bound
  `ctx.scoped(tenant).forget()` (no scope to omit). Under `strictScope`, a **scope-less** memory forget
  (`forget({})` or owner-blind `forget({ kind })`) **throws** — a tenant-blind wipe is unexpressible by
  omission.
- `forget({ scope, id })` / `forget({ scope, idPrefix })` — **tenant-fenced delete-by-key** (Feature B):
  `{ id }` / `{ idPrefix }` **combine** with the fence to drop **one row / one id's `#`-segments for that
  owner only** (since 0.34.0 this also deletes that tenant's own written/ingested docs under the same id/prefix, tenant-exact; never the stash) — the delete-side mirror of the `(scope, id)` upsert (supersede). The fence is
  **structural**: it matches the owner-qualified physical key, so a *foreign* tenant's id matches nothing
  and returns **`0`** (the fence, not id-matching, decides — exactly like a cross-tenant `get`). This
  retires the "scoped-`get` to verify, then owner-blind delete" bridge (which was safe only if ids were
  globally unique). `{ scope, by }` **still throws** (`by` is owner-blind provenance; combined with a
  fence it is the omission footgun — `scoped(A).forget({ by })` would inject `scope: A` and wipe all of A;
  use base `forget({ by })` for an owner-blind provenance delete). Reachable via the bound
  `ctx.scoped(tenant).forget({ id })`.

**`forget` can never touch indexed files** — it operates only on written
(`remember`-created) rows. To remove an indexed file from the store, delete the file and
re-`index()`. **`forget` is memory-only** — it does **not** reach the stash table; clean parked
payloads with `evict` (below).

### `ctx.stash(id, text)` → `void`
Park a payload in the **keyed agent-context store** — the durable half of *restorable compression*
(R-C4). Drop a large payload (a tool result, a fetched page, a file dump) out of your context window,
keep only the cheap `id`; `get(id)` rehydrates the full text on demand and `evict(id)` drops it.

- A stash is **not memory.** It lives in no FTS table, so `recall` **never** surfaces it — on any
  kind — and it is **never auto-pruned** (unlike episodes), so a restore always works. Reachable only
  by exact `id`.
- Upsert by `id` (also the rehydrate/evict handle — namespace it, e.g. `"stash:toolresult-42"`).
- Sync, and never embedded (a stash isn't meaning-searchable — that's the point).

*Library API only, by design — not a CLI or MCP tool. Parking a payload is a runtime mechanic the
host loop performs, not a call a reasoning model makes; the MCP surface stays the model's verbs
(recall/remember/impact).*

### `ctx.peek(id)` → `{ id, bytes, head, tail, createdAt, truncated } | null`
The **read-half of `stash`** — *handle / lazy-load* (R-I3). A cheap **head+tail** preview of a parked
blob *without* rehydrating it: where `get(id)` pays the whole payload's tokens back, `peek` returns only
the handle — `head` (a fixed-length prefix), `tail` (a fixed-length suffix — the *conclusion*: exit
code, failing frame, closing structure), `bytes` (the true octet size), `createdAt` (parked-at, ms), and
`truncated` (whether a middle span is elided). Reason over the handle; call `get(id)` to load the full
body **only if you decide you need it**. `null` for an unknown id.

- **Head+tail, not head-only.** For the payloads stash holds — logs, traces, tool results — the verdict
  is at the END, so a head-only preview would miss it. `tail` is empty when `head` already holds the
  whole payload (no middle to elide).
- **Bounded result, not bounded compute.** Only ~head+tail bytes return to the caller regardless of
  payload size — the blob stays out of your context/token budget (the point of a lazy-load handle).
  This is *not* a DB-time win: SQLite reads the column to `substr`/`length` it, so peek's local compute
  scales with payload (measured comparable to `get`, slower past a few MB — `get` directly if you'll
  load it anyway). An O(1) peek would need the byte size stored at write time (a deferred column).
- **Truncation is signalled, never lossy.** `truncated` + `bytes` tell you the preview omits a span; the
  untruncated body is always one `get(id)` away. `peek` is a read-only view.
- **Stash-only.** `recall` owns ranked retrieval over memory; a stash is a dumb keyed blob, so `peek`
  carries no weights and no ranking. `peek` on a memory id or a file path returns `null`.
- Library API only, same rationale as `stash`.

### `ctx.evict(idOrPolicy)` → `number`
The **cleanup-half of `stash`** (R-C4 / R-G7) — the runtime's stash deleter. Returns the count removed.

- **`evict(id)`** drops one parked payload; **`evict({ olderThan })`** drops anything parked before an
  epoch-ms floor; **`evict({ maxCount })`** keeps only the newest N by parked-at and drops the rest. Pass
  both `olderThan` and `maxCount` to apply them in turn (age first, then count). An empty policy throws.
- **Stash-only, by construction.** Unlike `forget` (which invalidates durable memory), `evict` touches
  **only** the `stash` table — a bulk age/size sweep can **never** reach a `fact`/`episode`. That safety
  is why the two are separate verbs (not one overloaded `forget`).
- **The runtime owns the policy; litectx owns the delete.** *Which* stashes are stale and *when* to sweep
  is the orchestration loop's call (e.g. bareagent); `evict` is the mechanism it calls.
- Library API only, same rationale as `stash` (orchestration plumbing, never a model-facing verb).

### `ctx.reviewCandidates(threshold = 5, opts?)` → `{ path, hits }[]`
The **human-in-the-loop promotion query** (review earned by use): agent-asserted facts
whose recall-hit count has crossed `threshold`, most-recalled first. The intended loop is
**yours, not litectx's**: show each candidate to a human, who either **validates** it —
`remember(id, text, { by: "human" })`, flipping provenance to durable/high-trust — or
**invalidates** it — `forget(id)`. Acting on a candidate removes it from the set (no
"reviewed" flag exists or is needed). The hit count gates *review*, never *ranking* —
frequently-recalled facts do not rank higher (that would be a feedback loop; ranking
weight is the 🚧 access-log tier, validated separately).
`opts.scope` (`string | GLOBAL`, multis M4) **fences the queue to one tenant** on a shared
instance — exactly like `recall({kind:'fact', scope})` (tenant → that owner's facts; `GLOBAL`
→ shared tier; omitted → the instance owner, or **throws** under `strictScope`). Prefer the
bound `ctx.scoped(tenant).reviewCandidates(threshold)` so the scope can't be forgotten.

### `ctx.promotionCandidates(threshold = 10, opts?)` → `{ path, hits }[]`
The **episode promotion query** — the agent-side first rung of the ladder (`reviewCandidates`
is the human-side second rung). Returns **agent-written `episode`s** **recalled, then fetched** (`get`)
at least `threshold` times within the **30-day rolling active window**, most-used first. `hits` counts
**distinct recall→fetch cycles**: each recall of the id counts at most once, and only if a `get` follows it
before the next recall (one recall + ten gets = 1) — an **AND, not a sum**: a fetch with no prior recall
counts nothing, and recalls alone never count (an episode that was only ever *returned* in results is not
"used"). Upgrading from ≤0.35.0: counts are not backfilled — episodes that qualified on recall count alone
drop out until recalled-then-fetched again. `recall({ body: true })` hands bodies back with
no `get`, so it also logs a fetch per fact/episode hit returned with a body — **for those callers the
signal is "returned with body", no stronger than the old recall count**. `reviewCandidates` (facts) is
unchanged and still counts recalls. Episodes are
the agent's *ephemeral scratchpad* (its own synthesized gotchas); they graduate by **use** into
durable facts. The intended loop is **yours**: read each candidate (`get(id)`), then write a
distilled `fact` — `remember(id, text, { kind: "fact", by: "agent" })` — which then rides the
`reviewCandidates(5)` → human-validate path above. **litectx flags, never summarizes** (no
extraction LLM): it gives the trigger; your agent writes the fact.

The count gates **distillation, never ranking** — a hot episode does not rank higher (the
feedback loop §4 forbids). Threshold defaults higher than facts' review (**10 vs 5**) because
episodes are noisier and more numerous. `opts.scope` fences the queue to one tenant exactly like
`reviewCandidates` (multis M4; prefer `ctx.scoped(tenant).promotionCandidates(threshold)`). Two
ephemerality rules keep the scratchpad bounded:
- **Soft-decay:** an episode older than 30 days drops out of this candidate set (the window gate).
- **Auto-prune:** each new episode `remember()` hard-deletes episodes past the 30-day window
  (cascading their text/embedding/recall-log) — self-bounding, no cron. Anything that mattered was
  already distilled into a fact, and **facts never prune**, so nothing earned is lost.

Unlike `reviewCandidates`, distilling does **not** remove the episode (there's no provenance to
flip) — it ages out of the window, or you `forget(id)` it after distilling. Re-distilling is
harmless: your fact `id` is a stable handle, so a second pass upserts the same fact.

### `ctx.recentActivity(opts?)` → `{ id, symbol, kind, lastEditedAt, edits }[]`
**"What was I working on"** — the code/doc chunks litectx most recently *witnessed* being
edited, newest first, within a recency window. `opts`: `days` (lookback, default 7),
`since` (epoch-ms window floor, overrides `days`), `limit` (default 20). Each row is a chunk:
`id` is its file path (feed it to `get`), `symbol` localizes within the file (`null` for a
file's anonymous chunks, which collapse to a single per-file row), `lastEditedAt` is the most
recent observed edit (epoch ms), and `edits` is how many index passes (sessions) changed it
in the window.

The edit stream is built **at index time**: each incremental `index()` diffs every new chunk
body against the stored `nodes` and logs the new/modified ones. A **cold first build or
`force` rebuild records nothing** (mass-loading isn't editing), so this stays empty until real
edits are observed — it reflects what litectx watched, not history before it was watching.

This is a **deliberately isolated read**: it never touches recall ranking. The witnessed-edit
signal's home is here (next-use / "where was I"), *not* in search scores — folding edit
activation into recall was POC-falsified as repo-dependent (it floats the same hot chunks for
every query), so the edit→recall re-rank ships at zero. `recentActivity` also writes nothing
to the recall audit log — it is not a demand signal.

### `ctx.recentMemory(opts?)` → `(Omit<Hit, "score"> & { createdAt, occurredAt? })[]`
**Recent written memory, newest first** — the recency sibling of `recall`, for the empty-FTS-match
fallback. When a query carries no usable term (an all-stopword *"what did I say"*), `recall` returns
`[]` (there is no relevance to rank on); call `recentMemory` to ground the agent on its latest memory
for the scope instead. The **consumer owns the policy** (whether/when to fall back); litectx owns the
mechanism — so it is a separate verb, not a `recall` flag (which would mix recency into a relevance
ranking and pollute the demand signal):

```js
let hits = await ctx.recall(q, { kind: "doc", scope, body: true });
if (!hits.length) hits = ctx.recentMemory({ scope, body: true });   // doc recency fallback

// the conversation window: this tenant's latest episodes, newest-first, role carried in meta
const turns = ctx.scoped(tenant).recentMemory({ kind: "episode", n: 20, body: true });
```

**Two axes, picked by `kind`** (multis M3 doc → M4 memory):
- `kind` omitted or `"doc"` → the **doc axis** (default; unchanged). Direct `doc` rows (those written
  via `ingest`/`remember`, blobs by filename), ordered by write time, fenced to `scope ∪ null-global`
  on `doc_scope.scope`, **expiry-aware** (expired excluded). Each row carries `createdAt` (epoch ms;
  `null` only for a doc written before this field shipped, which sorts last).
- `kind: "fact" | "episode"` (or an array of them) → the **memory axis** (M4 R3). `fact`/`episode`
  rows for the tenant, ordered by **`occurredAt` (episodes) / `createdAt` (facts)** newest-first,
  fenced on `mem_scope.owner` (`tenant ∪ shared`, session-aware) — the **same** fence as `recall`/`get`
  on memory, so KNN can't bypass it and neither can this. No per-row expiry on this axis (episode
  staleness is the 30-day prune; pruned rows are already gone). Each row adds `occurredAt` (epoch ms;
  `null` for a fact).
  > **Conversation-window gotcha (episodes are session-fenced).** Episodes are fenced by `session` as
  > well as owner (recency is not a ranking term, so a run's own episodes mustn't be buried by another's
  > — see the `session` config). So `recentMemory({ kind: 'episode' })` returns **only the current
  > session's** episodes when a `session` is set. To use it as a conversation window that **survives a
  > restart**, construct the instance **without an explicit `session`** (episodes write `session=NULL` →
  > always visible) or reuse a **stable** session id per chat; otherwise each restart's window starts
  > empty. **Facts are unaffected** (always cross-session).

The two axes resolve scope differently (`doc_scope` vs `mem_scope.owner`), so a single call mixes **one
axis only** — `doc` together with `fact`/`episode` **throws** (call once per axis). `opts`: `scope`
(tenant string or `GLOBAL`), `kind` (above), `n` (cap, default 10), `body` (inline verbatim text,
default off — `null` for a blob). Returns `recall`-shaped hits plus the time fields above and the opaque
`meta` when present — **where the caller parks `role`/turn markers for faithful history reconstruction;
litectx never parses the stored text**. Under `strictScope` a missing `scope` **throws** (either axis).
Like `recentActivity`, it writes nothing to the recall audit log (recency is not query-demand). Sync.

### `ctx.count(opts?)` → `number`
**Per-tenant memory count by kind** (multis M4 O1) — for *"you have N facts / M episodes / K docs
here"* surfaces (`/memory`, `/docs`) without pulling rows. Tenant-fenced + expiry-aware on the **same**
predicates as `recall`/`recentMemory`: `fact`/`episode` fence on `mem_scope.owner`, direct `doc` on
`doc_scope.scope` (expired excluded). A count is purely additive, so `kind` **may span both axes** in
one call — each kind is counted under its own fence and the totals summed.

```js
ctx.scoped("chat:42").count({ kind: "fact" });        // this tenant's live facts
ctx.count({ scope: "chat:42" });                      // facts + episodes + docs for the tenant
```

`opts`: `scope` (tenant string or `GLOBAL`), `kind` ⊆ `{fact, episode, doc}` — single, array, or
omitted (→ all three: the tenant's whole writable memory). `code`/file rows are repo-global and out of
scope here (use `size` for the grand total). Under `strictScope` a missing `scope` **throws** for any
axis touched. Sync, cheap (a `SELECT count(*)`).

### `await ctx.enumerate(opts)` → `{ items: EnumItem[], total, offset, nextOffset }`
**Exhaustive, rank-free, paginated walk of one memory kind** — the structural opposite of `recall`.
`recall` is FTS-gated, ranked, and capped: it answers *"the most relevant N"* and **misses the tail by
design** (measured 0.05–0.24 recall on a *"how many of these are X"* ask — BM25 caps at lexical hits,
KNN at `K`, and no `n` makes it exhaustive). `enumerate` is the read for **count / "all of them"**
batch questions: no query, no score, no embedder — an ordered `rowid` table read that runs identically
with the embeddings tier on or off. **API-only, never model-callable** (like `stash`): a deterministic
orchestrator is the only caller — an LLM must never be able to say *"dump everything"*. The primary
consumer is bareagent's RLM `scan`.

```js
// walk every fact for a tenant, in stable insertion order, judging each — the only honest count
let off = 0, all = [];
do {
  const page = await ctx.scoped("chat:42").enumerate({ kind: "fact", offset: off, limit: 200, body: true });
  all.push(...page.items);                 // page.items: { path, kind, format, occurredAt, body? }
  off = page.nextOffset;                   // advances by items.length; null at the last page
} while (off !== null);
// unioning every page === EXACTLY the tenant's fact rows — gapless, no dupes
```

`opts`: `kind` — **`fact` | `episode` only** (v1 is the memory axis; a non-mem `kind` **throws**);
`scope` (tenant string or `GLOBAL`); `offset`/`limit` (page window, default `0`/`100` — validated
non-negative / positive integers); `body` (inline verbatim stored text, default off — same fidelity as
`recall({body:true})`, `=== get(id).text`). Returns `total` (the kind's **scoped** count, `=== count`),
the page `offset`, and `nextOffset` (`offset + items.length` while rows remain, else `null`).
**Scope-fenced on `mem_scope.owner`** via the **same** resolver `recall`/`count` use (own ∪ shared only;
`GLOBAL` → shared tier; `strictScope` → a missing `scope` **throws**), so it cannot leak another
tenant's rows. Order is `rowid` (insertion order) → **deterministic and stable**, so a consumer's
multi-pass union/shuffle over `offset` is gapless. Writes **nothing** to the recall audit log (a full
scan is batch tooling, not user demand). `code`/`doc` enumeration (a second expiry-aware `doc_scope`
path, file-granular) lands when a codebase-scan consumer exists. (`OFFSET` is O(n) in SQLite; fine for
the row counts targeted — a `rowid`-cursor is the deferred large-store path.)

### `ctx.size()` → `number`
Stored item count: one per indexed file (code or md — an md file counts once however many heading sections it has), plus one per written memory row (docs, blobs, facts, episodes).

### `ctx.indexed` → `boolean`
Has this store had at least one `index()` pass? `false` for a folder nobody indexed (a fresh root, or one holding only `remember()`ed memory), `true` once a whole-index pass has run (even one cut short) or a `paths`-scoped pass has indexed any file; it survives a reopen. The rule: a stored index stamp that is not 0, or any indexed-file row. A cheap read that creates nothing. `recall`'s return is unchanged, so an empty result alone cannot tell "nothing matched" from "never indexed"; this can.

### `ctx.close()` → `void`
Closes the SQLite connection. Call it when done (especially for file-backed DBs).

### `await compress(node, opts?)` → `Promise<string>`
The **rank-tiered render** primitive (R-C7) — a free function, not a `ctx` method (`import { compress } from "litectx"`).
Given a graph node and a `level`, return its text at one of three fidelities:
- `node`: `{ text, format?, symbol? }` — `text` is the symbol's source (a chunk body); `format`
  (`"js"|"ts"|"py"|…`) is needed for `signature`/`drop`; `symbol` improves the `drop` marker. To get
  `text` from a `recall` hit: take `hit.chunk.{startLine,endLine}` and slice `get(hit.path).text` to
  that 0-based inclusive range; `format` is `hit.format`. (`recall`/`nodesForPath` give the line range,
  not the text — slice the file body yourself.)
- `opts.level`: `"verbatim"` → the body unchanged · `"signature"` (default) → the declaration header
  **with its doc**, implementation body elided · `"drop"` → a `"name …"` marker.
- The **signature** tier is tree-sitter-extracted (cut at the def's `body` field), so it keeps
  `export`/`async`/decorators/generics/multiline params, prepends a JS/TS JSDoc, re-attaches a Python
  docstring, and wraps a bare **method** chunk so methods compress too. **~82% byte savings with the doc
  kept** on real code. Unparseable content (markdown, a preamble chunk, an unknown `format`) falls back
  **losslessly to verbatim**.
- A **pure view**: no DB, no ranking, no weights — it composes with `recall` (which ranks the nodes)
  but owns none of its logic. Library API only (a render mechanic the host loop runs, like `stash`/`peek`
  — not an MCP verb). `COMPRESS_LEVELS` exports the level vocabulary.

### `await assemble(units, ctx?)` → `Promise<{ units, dropped, tokens }>`
The **budget-fit** primitive (RT-1) — a free function (`import { assemble } from "litectx"`), the CE
read-path keystone. A host loop hands litectx a neutral **unit** array (its messages, grammar-stripped)
plus a token budget; litectx returns the fitted **view** for the next model call. litectx owns *content
+ relevance*, never the provider's transcript grammar — so `role` is opaque to it, and two flags carry
the contract:
- `unit`: `{ id, role, content, kind?, format?, symbol?, pinned?, atomic?, tokensApprox? }` — `pinned`
  units are never dropped or reordered (system prompt, current task); `atomic` units sharing a group id
  (a tool-call + its result) are kept-or-dropped **whole**, never split (broken grammar is unrepresentable,
  not caught). `tokensApprox` is the caller's estimate (falls back to `chars/4`). `format`/`symbol` on an
  injected `kind:"code"|"doc"` unit enable the COMPRESS tier (below).
- `ctx`: `{ budget?, task? }` — `budget` in tokens (omitted → keep all); `task` is reserved (the SELECT
  slice was POC-killed — see Scope) and unused by the fit.
- **Returns** `{ units, dropped, tokens }`: `units` is the kept view in **original order** (cache-stable —
  pinned in place, no reordering); a unit down-tiered by COMPRESS carries `compressed: true` and its
  `content` is the signature (full body recoverable by `id`, like a drop). `dropped` is `[{ id, reason }]`
  accounting for **every** elided unit (no silent loss — restorable by `id` from the host's canonical
  transcript); `tokens` is the view size (best-effort ≤ budget; pinned that alone exceed budget are still
  kept — never a hard cap).
- The fit is **recency-anchored** — the constraint the budget-fit POC pinned (`poc/assemble-fit-*.mjs`):
  re-reads are recency-bound, not topic-bound, so it keeps the newest un-pinned units and never reorders.
  Deterministic & cache-stable (no DB, no model, no clock); **async** because the COMPRESS tier awaits the
  tree-sitter render (a pure parse — still reproducible).
- **COMPRESS budget tier (shipped):** when the fit would **drop** a parseable `code`/`doc` unit, it is
  instead recovered as its `compress()` **signature** (header + doc, body elided) — rank/recency-driven
  (reuses the fit's order, *not* a positional rule), fires only when the signature both saves bytes and
  fits. Validated on real functions through this verb: signature retrieval **8/8** vs drop **0/8**, mean
  saving **81%** (`poc/assemble-compress-seam-poc.mjs`).
- **Scope:** ships **FIT + COMPRESS**. **SELECT** (recall-inject new graph context) is *not* here —
  auto-SELECT on in-window signal was POC-killed (`poc/assemble-select-poc.mjs`); fetch your own code with
  `recall`/`get`/`impact` and pass injected `code`/`doc` units in explicitly (COMPRESS then tiers them).
  Library API only (a host-loop mechanic, like `compress` — not an MCP verb).

### `await summaryWindow(units, ctx?)` → `Promise<{ units, dropped, tokens }>`
The **rolling-summary** read-path verb (R-C6) — a free function (`import { summaryWindow } from "litectx"`)
that composes `assemble`. Under budget pressure it keeps the **last-N** transcript turns verbatim and rolls
everything **older** into one rolling summary, then budget-fits via `assemble`. litectx owns the *policy*;
the **host owns the model** — litectx never calls one.
- `ctx`: the same as `assemble` plus — `summarize` (**required to engage**): a host-supplied
  `(messages: {role,content}[]) => Promise<string>`; `summaryKeep` = N recent turns kept verbatim (default
  8); `summaryRole` = role for the summary unit (default `"system"`; role is the consumer's grammar, so the
  host names it); `summaryId` = its id (default derived from the folded range).
- **Engages only under budget pressure.** No `summarize`, or everything already fits the budget, or fewer
  than 2 older turns to fold → it is a plain `assemble` (no model call, no summary). So it is **never worse
  than FIT**.
- **The summary unit** carries `summary: true` and `summarizes: [ids]` (the turns it folded) and is placed
  as the **freshest** content — a cache-stable dynamic suffix, so the verbatim prefix stays byte-identical
  for prefix caching. Each folded turn is reported in `dropped` with **`reason: "summarized"`** (restorable
  by `id`, like a drop). If even the summary can't fit, it is dropped like any unit (**never an overflow**),
  and its folded turns degrade to `reason: "budget"`.
- Excludes `pinned`/`atomic`/`code`/`doc` from folding (pinned never elides; tool-call pairs never become
  prose; code/doc are the COMPRESS tier's job inside `assemble`). Library API only.
- Validated end-to-end with a live model (`poc/rc6-summarywindow-poc.mjs`): at equal budget, summaryWindow
  retained the dropped-turn answers FIT-drop lost (**3/3 vs 0/3**). Integration with bareagent's real
  `summarize()` seam is pending its §23 build; the verb works today with any host-supplied summarizer.

### `await trim(units, policy?)` → `Promise<{ units, dropped, harvest }>`
The **transcript-truncation** verb (R-C5) — a free function (`import { trim } from "litectx"`). Where
`assemble` produces a non-destructive per-step **view** (your canonical transcript is preserved), `trim`'s
intent is **eviction**: drop old turns by a recency heuristic and hand back exactly what was dropped so you
can **harvest-before-evict** (persist, then discard). A **thin verb** — it never reimplements the fit math.
- `policy`: **`maxTokens`** (SIZE) — delegates wholesale to `assemble`'s recency-anchored fit (incl. the
  COMPRESS rescue tier); or **`keepLastN`** (COUNT) — keep the N most-recent un-pinned **items** (an
  `atomic` group counts as one item). `maxTokens` wins if both are given; neither set → no-op (keep all).
- Both policies preserve the invariants: **`pinned` never drops**, **`atomic` groups are kept/dropped
  whole** (an atomic group with any pinned member is force-kept).
- **The eviction contract:** `harvest` is the array of dropped units **with content intact** (same ids as
  `dropped`) — the worklist to persist *before* you remove those turns from your canonical transcript. A
  unit `assemble` down-tiered to a COMPRESS signature stays in `units` (still present) → never harvested.
- COUNT is genuinely distinct from a budget: no `maxTokens` reproduces "keep the last N turns" once turn
  sizes vary (`poc/rc5-trim-poc.mjs`, C2a). Library API only.
- Typical interlock: `const { units, harvest } = await trim(msgs, { keepLastN: 12 }); for (const u of
  harvest) await lc.remember(u.id, u.content, { kind: "episode" }); /* then drop the dropped ids */`.

### `liteCtxAsStore(lc, opts?)` → a host `Store`
Mount an indexed `LiteCtx` as a host's swappable memory backend — the four-method `Store` shape
(`{ store, search, get, delete }`) a runtime like bareagent's `Memory` expects — so a substring-scan
`JsonFileStore` can be swapped for litectx in **one line**, host code unchanged, gaining ranked,
graph-aware recall. A free function (`import { liteCtxAsStore } from "litectx"`); it **copies** the
host's shape, no import of the host.

```js
const memory = new Memory({ store: liteCtxAsStore(lc) });   // lc: a LiteCtx (its own dbPath = isolation)
const id = await memory.store("Auth uses JWT", { tag: "auth" });  // → minted id; ranked, not substring
const hits = await memory.search("how does auth work");           // [{ id, content, metadata, score }]
```

- **`store(content, metadata?)` → `Promise<id>`** — mints a namespaced id (`"<kind>:<uuid>"`) and
  `remember`s. `metadata.kind` (default `"fact"`) and `metadata.by` drive the write; **every other key
  rides the sealed `meta` passthrough** and round-trips verbatim. The adapter is the store, so *it* owns
  the id — the host never supplies one.
  - **Adapter writes are gated + audited.** Because `store()` calls `lc.remember()`, any `writeGate` /
    `writeAudit` wired on `lc` applies to writes made through the adapter too — the consumer (e.g.
    bareagent's `Memory`) stays transparent; you wire the gate/sink **once on `lc`**, not per consumer.
- **`search(query, options?)` → `Promise<[{ id, content, metadata, score }]>`** — ranked recall with
  `{ body: true }` (content inlined). Targets **one kind** (`options.kind`, default `"fact"`) so scores
  stay comparable; `options.limit` caps results. `metadata` comes back whole (kind/by reassembled +
  the passthrough).
- **`get(id)` → `{ id, content, metadata } | null`** · **`delete(id)`** → `forget(id)`.
- `opts.kind` sets the default write/search kind. `store`/`search` are **async** (litectx embeds /
  ranks); `get`/`delete` are sync. Give each sub-agent its **own `dbPath`** for isolation — separate
  files, zero shared state.

### Named exports (advanced / extension)
- `compress(node, { level })` / `COMPRESS_LEVELS` — the R-C7 render primitive above.
- `assemble(units, { budget, task })` — RT-1 budget-fit a neutral transcript to a token budget (the section above).
- `summaryWindow(units, { budget, summarize, summaryKeep, summaryRole, summaryId })` — R-C6 rolling-summary read-path over `assemble` (the section above).
- `trim(units, { maxTokens, keepLastN })` — R-C5 transcript-truncation: evict old turns + return the `harvest` worklist (the section above).
- `liteCtxAsStore(lc, { kind })` — mount litectx as a host `Store` (the section just above).
- `toWriteAction(id, text, { kind, provenance, meta, injectionRisk })` → the pure write-gate emitter
  (the `{ type: "memory.write", … }` action shape); `WriteAudit` → standalone JSONL audit sink (ships no
  secret patterns; takes a host `redact`); `WriteDeniedError` → thrown when a wired `writeGate` denies a
  write (carries `.id` + `.decision`). See the `writeGate` config + `remember` write-gate note above (§10.1).
- `RipgrepMissingError` (`.code = "RIPGREP_MISSING"`) → thrown by `impact()` when `rg` is not on `PATH`
  (the caller sweep can't run; refusing beats a §7.2 false 0-caller reading). See the `impact()` note above.
- `observe(ctx)` → wrap a `LiteCtx` so every CE verb call is recorded into `ctx.trace` (the **contextgraph**
  pipeline view); `ctx.tap(verb, fn)` folds in free-function verbs; or just set `trace: true` on the config.
  `ContextGraph` → the recorder (`.json()` + agent-readable `.mermaid()`); `PRIMITIVES`/`VERBS_BY_PRIMITIVE`/
  `PRIMITIVE` → the Write/Select/Compress/Isolate verb taxonomy. Renders + full setup: `docs/product/graphs.md`.
- `KINDS: string[]` — the canonical memory-kind vocabulary a bare `recall(query)` groups
  over: `["code", "doc", "fact", "episode"]`. `code`/`doc` enter via `index()` (files,
  routed by extension); `fact`/`episode`/`doc` via `remember()` (direct writes).
- `WRITE_KINDS: readonly string[]` — the write-side subset `remember()` accepts:
  `["fact", "episode", "doc"]` (`KINDS` minus `code`, which enters only via `index()`).
  `remember()` validates against this exact constant, so bind it (rather than re-typing the list)
  when gating a config before you write — it can't drift if the write set ever changes.
- `GLOBAL: symbol` — the shared-tier scope sentinel (the `strictScope` / `scoped()` opt-in for the
  doc axis). A read/write **sentinel, never stored** (maps to `doc_scope.scope IS NULL`); pass it as a
  `scope` or bind `ctx.scoped(GLOBAL)` to act on the global KB deliberately. See the scope note + `scoped()`.
- `ScopedView` — the class `ctx.scoped(scope)` returns (exposed for typing; construct via `scoped()`, not directly).
- `Store` — the SQLite/FTS5 store class (used internally by `LiteCtx`; exposed for
  tooling and tests). Notable read methods: `count()`, `nodeCount()`,
  `nodesForPath(path)` → `{ symbol, node_type, start_line, end_line }[]`.
- `splitIdent(s)` / `keywords(query)` / `ftsMatch(query)` — the code-aware
  tokenizer primitives (identifier splitting, keyword extraction, FTS5 MATCH
  building). Useful if you build queries by hand.

> `ctx.store` is reachable but is **not a stability promise** pre-1.0 — the
> `nodes` schema is the substrate for in-progress slices and may change. Treat
> `index` / `recall` / `size` / `close` as the stable surface.

## Author-time discovery — `primitives.json`

The package ships a **`primitives.json`** manifest at its root: a machine-readable
index of every public primitive, meant for *author-time* discovery (browse
`unpkg.com/litectx/primitives.json` before you install, read it off disk, or —
since v0.33.1 — import it by subpath: `import manifest from 'litectx/primitives.json'
with { type: 'json' }`). It is **not** the runtime tool surface — the MCP server
is that.

A primitive is any exported symbol *or documented method of an exported class*
whose JSDoc carries an `@when` tag. Each entry is a uniform 7-field object —
`{ name, category, when, import, signature, fails, example }` — so a tool can read
this manifest and the sibling `bare*` kits' manifests identically. The
MCP-vs-code-only distinction (which verbs the model calls directly vs which
adopter code drives) lives in the `when` line, not a separate field. The manifest
is deliberately **version-less** — `package.json` beside it in the same tarball
carries the authoritative version.

It is **generated from the JSDoc**, never hand-edited: `npm run build:primitives`
writes it, and `npm run check:primitives` fails if the committed file diverges
from the JSDoc. `prepublishOnly` regenerates the manifest (so the tarball is never
stale), while the `check` staleness gate runs in CI and as part of `npm test`, and
a completeness test fails if a new public verb is neither manifested nor explicitly
excluded. So the manifest cannot
drift from the code. (Not every export is a primitive — error classes you catch,
vocabulary constants you read, and low-level tokenizer/embedder internals are
deliberately excluded; they remain in the API, just not in the discovery surface.)

## Consumption surfaces — CLI & MCP (slice 10)

The library is the core; two **thin adapters** ship in the same package, both wrapping the
public API above exactly as an external consumer would (nothing in the library knows they
exist — importing `litectx` as a lib loads zero surface code). Use whichever fits the caller;
mixing them over one `.litectx/index.db` is fine.

### `litectx` (CLI)

```
# embeddings (semantic recall) are ON by default; pass --no-embeddings for the BM25-only base
litectx index [root] [--force] [--no-embeddings]
litectx recall <query...> [--kind code|doc|fact|episode] [-n <n>] [--no-embeddings] [--no-log]
litectx get <id> [--no-log]                    # metadata → stderr, body → stdout (pipes clean)
litectx recent [--since <days>] [-n <n>]       # "what was I working on" — recent chunk-edits
litectx promotions [--threshold <n>]           # hot agent episodes to distil into facts (default 10)
litectx impact <symbol> [--file <path>]        # prints def / calls / imported-by / called-by lines + hedges
litectx remember <id> [text...] [--kind fact|episode|doc] [--by human|agent] [--no-embeddings]
litectx forget <id>            # or bulk: litectx forget --kind <k> / --by <b>
litectx help | --help | -h     # usage + the output-column legend (exit 0); also shown bare when not on a terminal
```

**Launcher commands** (one `litectx` from anywhere; `~` = `os.homedir()`):

```
litectx                                   # on a terminal (stdin AND stdout): title/status block + numbered menu (one choice, then it runs and exits; blank or unknown input is re-asked once) over the commands below
litectx start [path] [--port <n>] [--embeddings] [--no-open]
litectx stop
litectx restart [path] [--port <n>] [--embeddings] [--no-open]
litectx setup [--remove] [--dev]
litectx status [path]
litectx update
```
The menu is `1 start   2 stop   3 restart   4 index   5 setup   6 status   7 update   q quit`; each also works as the typed command. Pick 1 and 3 print `opening <folder> · <mode>` (the saved source in `ui.json`, never the current directory) before waiting; typed `litectx start` prints the same line on stderr when stderr is a terminal. The banner has two lines about folders: `here:` is the current folder and its index (`none here` when there is none; an index holding 0 files counts as none), `page:` is the folder the search page opens (the saved `ui.json` source, not the current directory), with its mode and, for a running page only, the file count it reports (counting a stopped page's folder would copy its whole index). Pick 4 starts from the current folder: with no index it shows the file count (a cheap count that stops at 5,000, from `git ls-files` where the indexer uses it) and a rough time with and without meaning search; with an existing index it says `<folder> is indexed · N files` and offers to update it. Then `y` indexes, another folder typed re-checks (an indexed one typed this way goes straight to indexing), `q` or empty cancels (exit 1); the home directory always gets the no-index question. Typed `litectx index` never asks. Ctrl+C stops a pass started from the menu (the menu closes its prompt first) and keeps the progress already committed. `stop` also stops a page that `start` is still waiting for.
- `start` runs `litectx ui` detached in the background (output in `~/.litectx/ui.out`, `{pid, port, url, startedAt}` in `~/.litectx/ui.pid`), waits until it answers, prints the URL and opens the browser (`xdg-open` / `open` / `cmd /c start`; failure ignored, the URL is always printed; `--no-open` skips it). **Only one search page at a time.** If any litectx ui is live (the pid file's, or a foreground `litectx ui` on any port — every `litectx ui` process registers itself in `~/.litectx/pages/<pid>.json` once listening and removes the entry on exit; a stale entry from a killed page is deleted on the next look; pages from an older litectx are still found through the pid file and the 20-port fallback range), `start` starts nothing, prints `already live: <url> — source <name> (<path>), pid <pid>`, opens the browser on it (unless `--no-open`) and exits 0; a `path` that differs from the live page's source adds `to search <path>, run litectx stop first` (it is not switched). A foreground `litectx ui` that finds a live page prints the same line and exits 1. A stale pid file is cleaned up. The check-and-start runs under an exclusive lock, `~/.litectx/start.lock` (created atomically with its content by hard-linking a private temp file, falling back to an exclusive create where hard links are unsupported; stale after a dead pid or ~20 s, and a stale lock is taken over atomically), so two `start`s (or a `start` and a foreground `litectx ui`) at the same moment cannot both launch: the loser reports `already live`. `stop` stops **every** live page (one `stopped <url> (pid N)` line each; a page that ignores SIGTERM for 5 s is reported with `kill -9 <pid>` and the exit code is 1; nothing running → `no search page running`, exit 0); it signals a pid only if the page itself reported it (`pid` in `/api/sources`) and, on Linux, its command line is `litectx ui` — never `litectx-mcp`. The status line and menu banner add `(+N more — run litectx stop)` if several are live, and `start` ends its output with it. The preferred port is 4747; with no `--port`, a port held by anything that is not litectx moves on to the next free one (4748, … up to 20 tries, then an error), for `start` and for foreground `litectx ui` alike. An explicit `--port` that is taken is an error, never moved. The pid file records the port actually used; `stop`, `status` and the menu banner read it from there. A program on litectx's ports that accepts a connection but never answers makes `status` and `stop` wait up to 10 s for it, and `start` up to about 20 s (the detached `litectx ui` repeats the live-check); a page that is only busy gets that time to answer.
- `stop` signals (SIGTERM) only a pid that is alive AND is a `litectx ui` process (checked through `/proc/<pid>/cmdline` on Linux, otherwise by its URL answering as litectx). A stale pid file is removed without signalling anything. Nothing running → says so, exit 0.
- `setup` wires Claude Code, all three parts, idempotently: the MCP server (`claude mcp add --scope user litectx -- node <pkg>/bin/litectx-mcp.js --embeddings`; if `claude` is not on PATH the command is printed instead), a `SessionStart` hook (`integrations/claude/warm-index.sh`) and a `PreToolUse` hook (`pre-edit-impact.mjs`, matcher `Edit|MultiEdit|Write`: for an `Edit`/`MultiEdit` it assesses the symbol enclosing the first line of each `old_string`, then every other symbol the edits (applied in memory, in order, `replace_all` included) change or remove; for a `Write` over an existing file, the symbols whose definition the new content changes or removes — up to 3, highest blast radius first; symbols past its sweep cap are named as not checked; a checked one ranked past the 3 shown is named when it has a reference or a mention, or sits on the first line of an `old_string`; if `impact()` itself fails, e.g. no `rg`, it says the check failed, why, and which symbols were not checked; never blocks and returns no permission decision, so your permission prompts stay as they are; silent when there is nothing to say; re-running `setup` over an older `Edit`-only install widens the matcher in place, or, if that group is shared with another hook of yours, moves litectx's entry to its own group), merged into `~/.claude/settings.json` (other keys and hooks untouched; an existing litectx entry is found by script filename and its path updated, never duplicated; a `settings.json.bak-<timestamp>` is written first; unparseable JSON, or a `hooks` entry (or hook event) of the wrong type, aborts without writing). `<pkg>` is the running package's own directory, so it works from a global install. **Checkout guard:** run from a git checkout (the package dir has `.git`), `setup` would point the hooks and MCP at your working tree, so it does not. It looks for the installed `litectx` on PATH (entries inside the checkout skipped; a link into a checkout does not count): on a terminal it asks `Set up Claude with the installed litectx at <dir>? [Y/n]` and, on yes, wires the installed paths; without a terminal, or with no installed copy, it refuses and writes nothing ("run `npm i -g litectx`, or pass `--dev`"). `--dev` wires the checkout on purpose; `--remove` works from anywhere. Setup is user-global (one registration + hooks covering every repo). `--remove` takes out only litectx's entries and runs `claude mcp remove --scope user litectx`. Only `~` is consulted (`CLAUDE_CONFIG_DIR` is not). A hook counts as litectx's only if its command runs `<pkg>/integrations/claude/<script>` where `<pkg>` is a litectx package (its `package.json` names `litectx`, or, for a stale path whose install is gone, the directory is called `litectx`) — a user's own `warm-index.sh` / `pre-edit-impact.mjs` elsewhere is never rewritten or removed.
- `restart` is `stop` then `start`, with the same output, flags and failures as each: nothing running → it just starts; if `stop` could not stop a page (exit 1) nothing is started.
- `update` is the only command that checks npm, and only when you run it (never at start, in the page, in the MCP server or in the background). The one other network use is the optional embeddings tier fetching its model (~23 MB) once on first use. It fetches `https://registry.npmjs.org/litectx/latest` with node's own `fetch` (5 s deadline, no `npm view`) and reads `.version`; a reply that is not `X.Y.Z` counts as unreachable. Newest → `You have the newest litectx (X).`. Newer → `litectx Y is out. You have X.`, then `Update now? (y/n) `: `y` runs `npm install -g --prefix <prefix> litectx@latest` (no shell, npm's output shown, 5 min deadline) and prints `Updated to Y. Then pick 3 restart.` (menu) / `Updated to Y. Then run litectx restart.` (typed); a failed install prints `The update did not finish. Run it yourself: <that command>` and exits 1; `n` prints `Not updated. To update later: <that command>`; a bare Enter asks once more and a second counts as `n`. Piped input (no terminal) never installs: the newer line, then the `Not updated` line, exit 0. Can't reach npm → `Could not reach npm to check. Try again later.`, exit 1. `<prefix>` comes from where the RUNNING litectx lives (its real path, symlinks resolved), so the install lands in the global that runs, not whichever one `npm` defaults to: only `<prefix>/lib/node_modules/litectx` counts. A checkout, `npx` or a local `node_modules` (and a Windows-shaped path, which cannot be told from a local install) is "not global": after the newer line it prints `Not a global install, so update it the way you installed it.`, asks nothing, runs nothing, exit 0. An update changes files on disk only: a running search page and a running MCP server keep the old code until restarted.
- `status [path]` (default cwd) is read-only: version and install dir; whether the search page is running; for the path, whether an index exists, files indexed, repos (folder-of-repos index), meaning on/off (any stored vectors) and when it was last indexed; whether the MCP server and both hooks are registered (the pre-edit hook reads `no`, naming the tools it misses, when its `matcher` does not cover `Edit`, `MultiEdit` and `Write`, as with an older `Edit`-only entry). It prints `index: incomplete — a build is running or was stopped; run litectx index` when a cold build is in progress or was cut short. It never creates a database or file.
- `index` with no path on a terminal asks for a folder (no default; blank is asked once more, then `no folder given`, exit 1), and ends by printing the JSON to register `litectx-mcp` in any MCP client plus a note that the server re-indexes on start. Scripted use (no terminal) is unchanged (no path = cwd). A leading `~` / `~/` (typed or passed) is the home directory; a folder that does not exist (or is a file) prints `no such folder: <path>` and exits 1 without creating anything. Colour (bold/cyan/green/yellow/red/dim) only when stdout is a terminal and `NO_COLOR` is unset (`FORCE_COLOR` forces it on).
All commands take `--root <dir>` (default: cwd). `remember` reads its body from the arguments
or, when absent, from piped stdin (`git log -1 --format=%s | litectx remember ep:release
--kind episode`). Exit 1: unknown id (`get`), nothing matched (`forget`), unknown symbol
(`impact`), and any bad invocation (prints usage to stderr); `help`/`--help`/`-h`/no command
print usage to stdout and exit 0. `--no-log` is the demand-signal opt-out (see Gotchas) — use
it for dashboards, CI, and batch scripts.

Output is **tab-separated** (composable with `awk`/`cut`; `help` prints this legend):
`recall` → `score  kind/format  path  → chunk-symbol:start-end  git:Ncommits/age(m|h|d)` (memory
hits append `provenance use:N`); `recent` → `age(m|h|d)  edits×  kind  path  › symbol`.

### `litectx ui` (localhost search page)

```
litectx ui [path] [--port <n>] [--embeddings]    # preferred port 4747 (next free one if taken; an explicit --port is never moved); Ctrl+C stops it
```
A search page for a **person** (a ranked list, not an answer): type a word or a question, get
matching docs and code across one repo or every repo under one folder. Prints the URL and the
active source and mode, e.g. `mode: all repos (45 found)`. With a `path` it is added as a source
(named after its folder) and made active; without one it opens the last active source.

- **Sources** are `{name, path}` pairs in `~/.litectx/ui.json` (`{ "active": "...", "sources": [...] }`;
  set `LITECTX_UI_CONFIG` to use another file). The page's top bar switches source; the *sources*
  panel adds, removes and sets the default. One folder is one source: adding a path that is already listed (trailing slash or symlink included) never makes a second entry (the search page refuses a listed path, trailing slashes ignored, with `already added as <name>`, name typed or not; a path that reaches the folder another way, such as a symlink, or a `POST /api/sources`, goes to the server, which re-selects the source when no name is given and refuses a given name with the same message), and a `ui.json` that already holds twins on one path is healed to one on the next start (the active twin wins; no index is deleted). The first run, with no sources, opens on the Add form.
  A small `● online` / `● offline` label at the far right of the title line shows whether the page's server still answers (it turns red within about 10 s of the server stopping and green again by itself when it is back, no reload).
  The click log (`ui-log.jsonl`, one `{ts, source, q, path, rank}` line per opened result) is
  written beside the settings file.
- **Modes**, detected from the path (absolute, existing directory): it has `.git` → **one repo**,
  using that repo's own `.litectx/index.db` (the one agents use, so nothing is indexed twice);
  no `.git` but git repos one level down → **all repos**, one combined index at
  `<folder>/.litectx/index.db` (`childRepos`); neither → refused ("no git repos found"). Only
  git-tracked files are read. **Removing a source never deletes a one-repo index**; for an
  all-repos index the Remove box can also delete it (unticked by default).
- **Indexing** runs once on start (incremental: only changed files are re-read), begun only after the page has answered its first request so a big folder cannot keep `litectx start` waiting, and on the
  *re-index* button. While a pass has files to index the busy label reads "building index: 2,100
  of 7,244 files" (`index({ onProgress })`), and a first build commits in batches, so search
  results fill in as it runs. **Embeddings are off** unless you pass `--embeddings` or switch *meaning* on
  (remembered per source); the first build is slow (about 15 minutes for ~7k files). An
  embeddings-off pass leaves vectors an embeddings-on writer (the CLI/MCP default) already built
  for unchanged files; a changed file loses its stale vector until the next embeddings-on `index()`.
- **Cancel and Ctrl+C**: while a pass runs, the *re-index* / *meaning* chip becomes **cancel re-index** /
  **cancel meaning**; the pass stops after the file in progress and the page says e.g. "cancelled · 3,146 of
  12,800 embedded · the next pass finishes the rest". Search keeps working and *meaning* stays on (partial
  vectors are kept; the next pass embeds only what is missing). Ctrl+C does the same and exits within seconds.
  A cancel before the first commit leaves the index unchanged.
- **Meaning while building**: during an index/meaning pass a search runs on keywords only (the page says so) instead of waiting on the in-flight embed; once the pass ends, meaning is back.
- **Results**: one `recall` over `doc` and `code`, interleaved by rank (per-kind scores are not
  comparable). The query is searched as typed; a repo name in it (all-repos mode) also filters to
  that repo. The page keeps its search in the URL hash, so Back, reload and bookmarks restore it. One entry per file with "+N more sections", and old/tests last (a dir segment
  `archive|poc|test|tests|logs`, or `.test.` in the name, goes after the rest). Line numbers
  shown are 1-based.
- **Security**: it listens on `127.0.0.1` only; requests whose `Host` is not `127.0.0.1:<port>` or
  `localhost:<port>` are refused (DNS rebinding); POST/DELETE with a foreign `Origin` are refused;
  `/view` serves only files that are in the active source's index (an untracked `.env` in the root
  is refused) and whose real path is inside the source root (`../` and symlink escapes are rejected); everything rendered is HTML-escaped and a strict CSP is set (including `frame-ancestors 'none'`, so no other site can frame the page); a POST body over 64 KiB gets a `413 body too large`. `/view` without `s`/`e` shows the plain file, nothing highlighted. `.md` files open formatted (`/view?p=…&raw=1` gives the numbered-lines view; a `formatted | lines` switch sits beside the path): raw HTML in the file stays escaped text, and only `http(s)://`, `#anchor` and relative links become links. There is no
  authentication, so do not forward the port. The *open in PyCharm* button
  POSTs `/api/open {path, line}` and the server runs `<editor> --line N <abs path>` detached (no shell; same
  Host/Origin checks and indexed-only rule as `/view`). The launcher is the `editor` field of
  `~/.litectx/ui.json`, else auto-detected (`pycharm` on PATH, `/opt/pycharm/bin/pycharm`, JetBrains Toolbox,
  snap); none found is an error naming the setting.

### `litectx-mcp` (MCP server)

A hand-rolled **stdio** MCP server — newline-delimited JSON-RPC 2.0, spawned and owned by the
MCP client, **not a daemon** (exits when the client hangs up; the no-service rule holds). Zero
dependencies beyond litectx itself. Client config:

```json
{ "mcpServers": { "litectx": { "command": "litectx-mcp", "args": ["--root", "/path/to/repo"] } } }
```

The spawned instance runs the **semantic tier ON by default**; pass `--no-embeddings` for BM25-only. The tools are the public
operations: `index`, `recall`, `impact`, `get`, `recent`, `promotions`, `remember`, `forget` — recall
returns scored *pointers*, `get` fetches a body, `recent` lists witnessed chunk-edits, `promotions`
lists hot episodes to distil, same contract as the lib. Tool failures come back
in-band (`isError` results an agent can read and self-correct); protocol errors are reserved
for malformed JSON-RPC. **No `log: false` is exposed over MCP** — an MCP client is a live
agent, which is precisely the demand the audit log exists to capture; non-demand consumers
belong on the lib or the CLI's `--no-log`. When the folder is not indexed yet (`ctx.indexed` is false), `recall`, `get` and `impact` replies carry a second text block, `note: this folder is not indexed yet; run the index tool, then ask again.`; the first block is the unchanged answer.

**Warm-on-boot.** An MCP-only host has no SessionStart hook to build the index, so right after
answering the `initialize` handshake the server kicks a **background** `ctx.index()` — fire-and-forget,
the handshake never waits on it, and a rejection is logged to stderr (never the JSON-RPC stdout stream).
A cold first build is one-time per repo; warm boots are a ~ms no-op. Set `LITECTX_NO_WARM_INDEX` to opt
out and manage indexing yourself. **The home directory is never warmed:** when the served root is the home
directory (compared by real path) the pass is skipped and one stderr line says so — it is not a project, and
a pass over it would run for hours. Every other root warms as above. The background rebuild is **atomic** — its destructive clear runs inside
the same transaction that re-populates the index, so a `recall`/`get` arriving mid-rebuild sees the old
complete index or the new one, never an empty window. (A failed warm-index is retried on the next
`initialize`, bounded to a few attempts so a persistently-failing index — read-only or full disk, a
corrupt db — can't thrash a full rebuild on every reconnect.)

**The surfaces expose the core options, not every lib option — deliberately.** Lib-only
(use `import { LiteCtx }` if you need them): pathspec-scoped indexing (`index({ paths })`),
multi-kind recall arrays (`kind: ["code", "doc"]`), `remember`'s `format` override and
`occurredAt` backdating (a surface writes an episode as happening *now* — backdating is an
ingestion concern), and the embeddings fusion knobs (`embedWeight`, `embedModel`,
`embedder`). Both surfaces stay thin adapters; anything beyond their flags/arguments is the
library's job, not a surface re-export.

## The `nodes` substrate (slice 2)

Indexing now also splits each file into **symbol/section chunks** with line
ranges, stored in a `nodes` table:

- **Code** (TS, JS, Python) → one chunk per function / method / class (generator
  functions included, plus TS interface / type / enum / abstract class), and a
  "preamble" chunk for top-level lines (imports, module constants/docstring).
  Parsing uses **tree-sitter** (vendored WebAssembly grammars). Over-counting
  (e.g. nested arrows) is acceptable by design — the eventual output is a risk
  *bucket*, not a precise reference list.
- **What counts as a definition** (a name `impact()` can assess): the declarations above; a function
  value named by its binding (`const f = () => {}`, `let f = async function () {}`, a class field
  `handle = () => {}`, `exports.f = …` / `module.exports.f = …`); and a module-level constant (JS/TS
  `const|let|var X = …`, Python `X = …`), which `impact()` looks up on demand, only when no other
  definition has that name (or none is in the `file` you pick). Not definitions: `require()` bindings, other member assignments
  (`obj.f = () => {}` patches someone else's name), object-literal properties, and wrapped values inside a
  function (`const cb = useCallback(() => {}, [])`). Constants are not chunks, so the pre-edit hook
  says nothing for an edit to one. Bound names add no term weight to recall.
- **Markdown** → one chunk per heading section (every level `#`..`######`).
- **Anything else / parse failure** → a single file-level chunk (never throws).

For **code**, these chunks are **additive**: recall still gates on the file-level FTS index, so
they don't change ranking; they feed block-level git signals, graph edges, and the impact view.
For **markdown** the chunks *are* the recall rows — see below.

### Markdown sections as rows (0.34.0)

An md file indexed by `index()` (or ingested via `ingest()`) becomes **one `doc` row per heading
section** instead of one whole-file row. A doc hit therefore points at the section that matched, with its
line range, and `get(path, { startLine, endLine })` fetches just that section (same hash gate as code).
On fresh real questions this put the right section in the top 5 for 22/30 (bareloop) and 19/30
(bareagent) questions with embeddings off, 25/30 and 23/30 on; whole-file search on the same questions gets
12/30 and 12/30 off, 13/30 and 11/30 on.

- **Vectors re-rank only.** With embeddings on, each section gets its own vector (`doc_sections.vec`) and
  backfill fills any vectorless section. Embeddings **re-rank** doc hits; they never nominate doc
  candidates (KNN nomination stays fact/episode only).
- **Separate FTS table.** Doc rows live in `doc_fts` (same unstemmed tokenizer); the `docs` FTS table is
  code-only, so md content never perturbs code BM25 statistics (a mixed repo ranks code identically to a
  code-only one).
- **Tenant-qualified keys.** Scoped direct docs (`remember(..., {kind:'doc'})` and `ingest()` under a
  scope) are keyed `scope\x1Eid` (global: `\x1Eid`), a key namespace of their own, apart from the fact/episode
  keys, in both tiers. This fixes a bug where tenant B ingesting the
  same filename as tenant A deleted A's doc. Scoped `forget({ id })` / `{ idPrefix }` now also deletes
  that tenant's own docs (tenant-exact, never another tenant's or the shared tier's).
- **`.eml`** is ingested as plain text (chunked), like `txt`.
- **Upgrade cost.** Migrations run automatically on open (rows move to `doc_fts`, scoped docs are
  re-keyed, and a one-time full index rebuild is forced). The first `index()` after upgrading rebuilds
  everything: measured cold with embeddings on, ~146 s on a large docs repo and ~42 s on a smaller one
  (vs ~6 s no-change); the db grew ~7.6 → 12.4 MB. After that only changed files re-embed. Until that full `index()` completes, indexed md is not searchable: `recall({ kind: 'doc' })` returns `[]` for it, with no error (a `paths`-scoped pass re-indexes only the files it names).

## Architecture

One SQLite file holds three FTS5 tables — `docs` (code only, keyword-exact),
`doc_fts` (docs, same unstemmed tokenizer; file-indexed and direct-written docs
share it, discriminated by a `source` column) and `mem` (facts + episodes,
porter-stemmed) — plus a `file_index` table
for incremental change detection, a `nodes` table for the symbol substrate,
`edges` (imports → spreading; impact), `git_sig` (activity metadata),
`file_embeddings` (the opt-in tier), `recall_log` (the slice-7 audit/access
log), and two **non-FTS sidecars** for written memory — `mem_text` (verbatim
text) and `mem_meta` (the sealed opaque-metadata passthrough, RT-3): both live
outside every FTS table by design, so they're returned but never searched. A `kind` routes to exactly one FTS table, and kinds never share a ranking,
so BM25 scores never merge across tables. Indexing is **routed by file
extension** (never by content) and
prefers `git ls-files` (tracked files, respects `.gitignore`), falling back to a
filesystem walk that skips the usual noise directories. The whole thing runs
synchronously against the file except parsing, which uses an async WASM runtime.

## What's NOT in litectx, and why

- **No LSP / language server — ever.** Edge resolution is `ripgrep -w` + tree-sitter
  queries only; accuracy comes from per-language config. litectx is near-perfect at
  *detecting* call/import syntax and deliberately *imprecise at resolving bindings* —
  it **over-counts by design** (PRD §7). **Where the imprecision is risk-free vs. where
  the safety contract bites:** in **recall** (shipped — import-spreading), an edge only
  nudges a rank, so over- *or* under-counting is harmless; recall makes no isolation
  claim and carries none of the risk. The contract applies to the **impact** view
  (roadmap), where "isolated → safe to change" *is* load-bearing: **over-counting
  connectivity is safe (errs cautious); under-counting is dangerous** (a false
  "isolated" breaks hidden consumers). So when impact lands, a high/connected result is
  a normal claim, but **"isolated / unused / low-risk" is only ever a hedged review
  candidate, never a guarantee** — and dead-code is "likely-unused, review," never
  "safe to delete." Precise import-vs-usage binding is a non-goal. Closed decision.
- **No embeddings by default.** The semantic tier ships (slice 6) but is the single
  **opt-in**, off by default: dual-hybrid (BM25 + spreading) ≈ 85% vs tri-hybrid ≈ 95%,
  and embeddings add cold-start model-load latency + an ML dependency not worth
  defaulting on. Turn it on with `embeddings: true` + `npm i @huggingface/transformers`.
- **No service / daemon / network / telemetry.** It runs in your process against a
  file on disk.
- **No alternative store.** SQLite + FTS5, single file. BM25 is native in SQL;
  vectors (embeddings tier) would live in the same file. Closed question.
- **No token-budget / guardrail / prompt-assembly concerns.** That is the
  caller's (harness) layer. litectx returns ranked results; what you do with them
  is policy.
- **No extraction LLM, no trust funnel, no consolidation.** `remember()` stores what you
  hand it — litectx never runs a model to distill docs into facts, decide what's worth
  remembering, merge near-duplicates, or run the human-review loop. It supplies the
  *mechanism* (write, recall, the `reviewCandidates` trigger, promote/forget actions);
  *what* becomes a fact and *which* facts get promoted is consumer policy. litectx is the
  low-write-bar retrieval store (write freely; only relevant items surface) — curating a
  high-bar "hot" always-injected memory on top of it is your layer.
- **No content sniffing.** Language is decided by extension only.

## Gotchas

- **Doc and code recall is word-gated; meaning only re-ranks.** A `code`/`doc` hit must share a
  query word (BM25 is the gate). Embeddings re-rank that pool but never nominate into it, so a
  paraphrase with no shared word will not surface a doc or code hit. Only `fact`/`episode` memory
  is nominated by meaning (the KNN union). Use recall to find *where* to look, then `get` the
  section or grep inside that file.
- **Measured docs-search result (2026-10-09, pre-registered).** 24 fresh questions (12 plain, 12
  reworded) about two projects' md docs, 2 runs each, at about 50 and about 1,500 docs. An agent
  with litectx + grep answered as well as grep alone (correct 45 vs 36 at the small
  size, 42 vs 42 at the large; the small-size edge is largely the neighbour-section reads below) at about 25-35% lower total cost (cost ratio 0.65 small, 0.75 large).
  Tokens: about a third fewer when the question's wording differs from the docs (ratio 0.67 at
  both sizes), about 7% fewer when it matches (0.93); across all questions the median-token ratio
  was 0.88 / 0.92, which missed the pre-registered 0.75 bar. The saving held as docs grew about
  30x. Limits: one owner's two repos, a padded (not naturally grown) corpus at the large size,
  small n (24 questions, k = 2), and the edge comes partly from reading a section together with
  its neighbours rather than from ranking alone. Grep-only's dominant failure was reading too
  narrowly and missing facts.

- **`index()` and `recall()` are async; `size()`/`close()` are sync.** `await` index and
  recall; don't `await` size/close.
- **Recall is BM25 + spreading** (kind-scoped), plus a **semantic-cosine re-rank** when the embeddings
  tier is on (it nominates only for fact/episode). **recency** effects (base-level activation) remain the access-log tier and
  won't appear from git history alone — the POC showed git-seeded recency is repo-dependent,
  so git ships as grounding metadata, not ranking weight.
- **Unscoped `get(id)` across tenants.** When several tenants share an id, an unscoped non-strict
  `get(id)` returns the shared/global row if one exists, else the first tenant row in path order. Use
  `scoped(tenant).get(id)` (or `strictScope`) when ids can collide.
- **A doc and a fact with the same id are independent** (fixed in 0.34.0; before, within one tenant or in the
  global tier they shared `mem_text`/`mem_meta` rows). `get(id)` with no kind resolves, in order: the caller's own fact, the shared (global) fact, then docs (the
  caller's own doc, the shared doc), then indexed files. So a fact beats a doc of the same id, even a tenant's own
  doc behind a shared fact; use `recall`/`recentMemory` (kind-specific) or distinct ids to address the doc.
- **First `index()` after upgrading to 0.34.0 is a full rebuild** (md sections + per-section vectors) —
  expect minutes with embeddings on, not seconds. It runs once.
- **Same-mtime + same-size content swap.** Change detection fast-skips on
  `(mtime, size)`; an edit that lands within one filesystem mtime tick *and* keeps
  the exact byte length can be missed. Use `index({ force: true })` to be certain.
- **Scoped passes don't delete.** `index({ paths })` never removes files outside
  the given pathspecs — by design. A full `index()` reconciles deletions.
- **`git ls-files` is preferred.** In a git repo, only tracked files are indexed
  (untracked files need `git add` or a non-git fallback). Outside a git repo, a
  filesystem walk is used instead.
- **`recall()` and `get()` write — unless you opt out.** Since slice 7, every recall appends
  its hits to the `recall_log` audit table, and since slice 9 every `get` appends a fetch row
  (tagged `action: 'fetch'`, kept apart from recall's demand signal; `recall({ body: true })` also logs one
  for each fact/episode hit returned with a body) — so by default both need
  a writable db, and the log grows with use (append-only; small rows, but unbounded — pruning
  policy is yours until the access-log tier defines one). Pass `{ log: false }` for read-only
  opens and for any consumer whose queries aren't real demand (dashboards, CI, batch tooling)
  — the log is a demand signal, and non-demand traffic pollutes it.
- **`get()` on a file reads disk, not the index.** The store keeps a processed *searchable
  surface*, not a copy of your files — so `get("src/auth.js").text` is the file as it is
  *now*, even if it changed since the last `index()` (and `null` if it was deleted; the
  next `index()` sweeps the row). Written memory (`fact`/`episode`/direct `doc`) is the
  exception: it has no file behind it, so its raw text is stored and returned verbatim.
- **Facts/episodes recall across word forms; docs and code stay keyword-exact — deliberately.**
  `fact`/`episode` recall is porter-stemmed: *"refund policy"* finds a fact stored as
  *"refunds are honored…"* (inflection — plurals, -ed/-ing — is covered; derivational shifts
  like "deployment"→"deploys" and compounds like "rollback"→"rolled back" are not). `doc` and
  `code` are **not** stemmed: in code, word-forms are distinct symbols (`token`/`tokens`/
  `tokenize`), and stemming measurably hurt code ranking — so an FAQ written via `remember`
  still needs exact words (or key terms repeated in its `id`, which is indexed). Pure
  paraphrase ("money back" → "refunds") matches nothing lexically for any kind. **With the
  embeddings tier on, `fact`/`episode` close that hole (slice 11 — KNN union):** cosine
  *nominates* up to 8 stored vectors nearest the query into the pool, so "money back" reaches
  the refunds fact with zero shared words (bench: para MRR 0.000 → 0.574, top-3 83%, with exact
  and morph held). Two honest limits: it needs the tier **on at write time** (a fact written with
  the tier off has no vector and never nominates — re-`remember` it to embed it), and an
  off-topic query may still surface weakly-similar facts ranked low (only zero/negative
  similarity is never nominated). `doc`/`code` remain strictly BM25-gated — there the tier only
  re-ranks the lexical pool, so with the tier **off** (the default), *write facts in the words
  you'll query* is still the rule.
- **`forget` only forgets written memory.** It cannot remove an indexed file (delete the
  file + re-`index()` for that), and `remember` cannot overwrite an indexed file's row —
  the two populations share the store but are write-isolated by design.
- **The embeddings tier loads a remote model file (optional dep only).** Turning it on pulls
  `@huggingface/transformers`, which fetches the default `Xenova/all-MiniLM-L6-v2` model once from
  the HuggingFace Hub on first use and parses an ONNX **model file** — so only load models from a
  source you trust. (The optional dep's transitive chain is `npm audit`-clean as of the
  `@huggingface/transformers` v4 migration; the older `@xenova/transformers` chain carried
  `protobufjs` advisories.) The deterministic BM25 core — the library default — pulls none of this
  and runs fully offline.
- **Upgrading over an old index db is safe — the store self-heals on open.** A db created
  by ≤ 0.1.0 (its `docs` table predates the write-path columns) is detected and rebuilt on
  the next open — it can only contain re-indexable files, never written memory, so nothing
  is lost; run `index()` once to repopulate. Newer column-additive deltas are applied with
  `ALTER`, preserving data. You never need to delete `.litectx/` by hand.
- **`close()` matters for file DBs.** The store uses WAL; close to flush cleanly.
- **`impact()` requires `ripgrep` (`rg`) on `PATH`.** The caller sweep shells out to
  `rg -w`; it is **not** bundled. If `rg` is missing, `impact()` **throws
  `RipgrepMissingError`** (`.code = "RIPGREP_MISSING"`, exported) rather than let the
  empty sweep read as **0 callers** — that silent under-count is a §7.2 false-isolation,
  the one dangerous error, so it refuses loudly instead. Install ripgrep on any host (CI,
  container, dev box) that calls `impact()`; catch the error by `.code` if you'd rather
  degrade than fail. `recall()` and `index()` do **not** need it.

## Constraints

- **Runtime:** Node **≥ 18**, ESM only (`"type": "module"`). **`ripgrep` (`rg`) on
  `PATH`** is required for `impact()` (not for `recall`/`index`) — see Gotchas.
- **Dependencies (shipped):** `better-sqlite3` (native SQLite) and
  `web-tree-sitter` (WASM parser runtime, pinned). The 4 grammars (Python, JS, TS, TSX)
  are **vendored** in the package (~5.9 MB unpacked) — no extra grammar download.
- **Indexed languages (v1):** TS/TSX (`.ts` `.tsx` `.mts` `.cts`), JS/JSX (`.js` `.mjs` `.cjs` `.jsx`), Python (`.py` `.pyi`) as code, plus Markdown (`.md`) as docs. Adding a
  language is tree-sitter queries + edge config, not a core change.
- **One index = one SQLite file.** Rebuildable from source at any time.
