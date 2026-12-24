# Changelog

All notable changes to this project are documented here, following
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).


## [0.44.0] - 2026-12-24

**Upgrading from 0.43.x**

- **The first `index()` after upgrading does one full re-index.**
- **`impact()` numbers can read lower or higher:** risk now counts code only, and a number of missed callers and definitions are fixed.
- **You may see edit permission prompts you didn't before.** Run `litectx update`, then `litectx setup`.
- **The optional `mammoth` peer (DOCX ingest) now starts at `^1.13.0`.**

### Security

- **The optional `mammoth` peer (DOCX ingest) now starts at `^1.13.0`.** 1.12.2 and older have GHSA-fp33-4hh4-xjj5: a DOCX of a few KB with a crafted embedded style map could freeze `ingest()`, and the process with it, for seconds or longer. If you have an older `mammoth` installed, run `npm i mammoth@^1.13.0`, otherwise npm may stop with ERESOLVE. The newer `mammoth` backslash-escapes more punctuation (link targets; in 1.13.1 also `<`, `>` and `&`), so the stored text of a DOCX ingested again can differ in those backslashes; the words searched are the same.

### Changed

- **The pre-edit hook no longer skips your edit permission prompt.** Since v0.4.0 it answered `permissionDecision: "allow"` for the edits it reported on, which in Claude Code approves the edit without asking you. It now only adds its warning, so **you may see edit prompts you didn't before**. The hook runs from the installed package, so updating litectx (`litectx update`) delivers this. **Also re-run `litectx setup`:** an existing `"matcher": "Edit"` entry stays until you do, so `MultiEdit` and `Write` are not checked before that.
- **`impact()` risk now counts code only.** `refCount` is `max(confirmed, codeMentions)` instead of `max(confirmed, mentions)`: comments, docstrings, plain string text and docs/config files (`.md`) are shown but no longer counted, so **a symbol may read lower than before**. String keys, names in a JSDoc `{type}` expression or a Python forward-reference annotation (`"list[Foo]"`, `"Foo | None"`) and anything that could not be classified still count. A symbol whose only mentions are noise is still hedged ("no code references … NOT a confirmed isolation"). Inside a string the name counts when it is the whole literal, joined into a path (`mock.patch("pkg.mod.name")`, `"pkg.mod:name"`, `"#name"`) or written as a call (`onclick="name()"`); prose and static `import` / `export … from` file specifiers do not. An inline `require()` / `import()` specifier counts, as an import (`app.use(require("./auth"))`, `lazy(() => import("./Auth"))`), unless the same assignment already writes the name on its left side (`const auth = …`, `const { auth } = …`, `const { auth: a } = …`, `auth = …`), so that line counts once. Only prose files (`.md`, `.markdown`, `.rst`, `.txt`) count as docs: other file types with no parser (`.vue`, `.html` from a custom `include`) stay counted. `mentions` is unchanged; new `Impact.codeMentions`; the CLI and hook header read `(confirmed N / code N / mentions N)`. The unconfirmed-mentions hedge ends `(not counted: …)`, and when everything else was confirmed that note is a line of its own. Docs files no longer use up the 300-file confirm cap, and files are confirmed in path order, so which ones fall past the cap is stable.
- **Dependencies:** the optional peer range for `@huggingface/transformers` stays at `^4.3.2`. 4.2.0 was tried and runs, but gives slightly different vectors on long files (cosine about 0.997 to 0.999 against 4.3.2), so it isn't claimed as supported. If you are on 4.2.x, upgrade (`npm i @huggingface/transformers@^4.3.2`), otherwise npm can stop with ERESOLVE.

### Fixed

- `impact()`: a use on the same line as the definition (`const size = (p) => p.length; export const total = size([1]);`, or a module constant) was taken for the definition itself and read as 0 refs, low. Only the definition's own span and its doc comment are left out now, to the column, **so some symbols read higher**.
- Pre-edit hook: an `Edit` assessed only one symbol, picked by line patterns, so it reported the wrong one (with its lower risk) for edits inside constructors (now the class), under multi-line signatures and in TS methods with return types, and missed the others when an edit spanned two functions, used `replace_all`, or started above the function it changes. It now picks symbols with the indexer's chunker on the file's current content and assesses the one on the first line of each `old_string` and every other symbol the edit changes or removes; an edit in a local arrow helper reports the helper and the enclosing function. Known gap: a multi-line `old_string` with LF line ends does not match a CRLF file, so that edit is not assessed.
- `litectx status` said the pre-edit hook was wired without reading its matcher. An older `"matcher": "Edit"` entry now reads "no", names the edit tools it misses, and points to `litectx setup` (the menu banner says "partly set up").
- Pre-edit hook: the HIGH IMPACT line no longer says "review the callers above before editing": Claude reads it after the edit has run.
- Pre-edit hook: a corrupt or unreadable `.litectx/index.db` crashed it (exit 1, stack trace); it now says the check failed and why.
- `litectx ui`: "already added as …" no longer reappears as a search error after the sources panel is closed.
- `litectx ui`: the idle status check no longer rebuilds an unchanged filter line, so a chip keeps keyboard focus.
- `impact()`: JS/TS generator functions (`function*`, `async function*`, generator expressions) read "not defined"; they are definitions and chunks now. **The upgrade triggers one full re-index.**
- `impact()`: a call inside a callback lost the name of the enclosing function in `called-by`.
- `impact()` on `__init__`, `__new__` or `constructor` called a class that is plainly constructed a "review candidate"; it now says to run impact on the class name and names the classes.
- `impact()`: markdown headings were listed as definitions (and callees).
- `impact()`: a call on another receiver inside a same-named def (`self._db.close()` in `close`, `this.inner.run()` in `run`, `super().name()`) was dropped as recursion. Only `name()`, `this.name()` and `self.name()` are still excluded; some tree recursion (`n.next.walk()`) is now over-counted, **so some symbols read higher**.
- `impact()`: a sweep cut off by the output buffer is hedged instead of silent; outside git, `node_modules` is not swept.
- `.mts`, `.cts` and `.pyi` files were neither indexed nor searched for callers.
- `impact()` returned "not defined" (and the pre-edit hook stayed silent) for functions bound to a name (`const f = () => {}`, class-field arrows, `exports.f = function`), TS `enum` and `abstract class`, and module-level constants. All are definitions now; constants are looked up on demand. Because such a definition itself (its own span, not the rest of its line) is no longer counted as a mention, and same-name locals now count as definitions, `refCount` can read lower for a name that also has one. `enum` and `abstract class` now get chunks of their own, so a recall pointer into such a file can show their name and line range where it showed a wider one before; their names get no ranking boost, nor do bound names. A pointer's label can now show the bound name instead of `arrow_function`. **The upgrade triggers one full re-index.**
- `impact()` missed callers in hidden directories (`.github/scripts/`) and in tracked files that `.gitignore` matches: the sweep now covers every indexed file.
- `impact()` lost calls made under another name (only a rename through a barrel was followed), reading low: renamed imports (JS, Python `from m import f as g`, CJS `{ f: g }`), CJS `const g = require("m").f` (also `(await import("m")).f`), a default import named differently from `export default f`, `export { a as b }`, `export default x`, `module.exports = x`, and a package `__init__` alias. These are confirmed callers now, tagged with `alias`; multi-hop barrels are followed.
- `impact()` on a stale index dropped real callers that had moved onto the old definition lines, said "not defined" for a new function, and missed a new file's definition of a name already indexed elsewhere. Changed files are now read from disk (nothing is written), with an `index is stale for …` hedge; a definition in a file git does not track (never indexed) gets a `not tracked by git: …` hedge instead: only git-tracked files are indexed, so `git add` a new file and then run index; ignored files, submodules and nested repos stay unindexed.
- **`.tsx` and `.jsx` files were invisible** to `impact()` and `recall()` (not in the default `include`), so a function used only from components read as 0 callers / low risk with no hedge. Both are now indexed; `.tsx` has its own `format: "tsx"` and grammar (vendored `tree-sitter-tsx.wasm`, +2.4 MB). A JSX render (`<Widget />`, `<Widget>…</Widget>`) counts as a confirmed call of `Widget`; its closing tag is not counted again. **The upgrade triggers one full re-index.** A custom `include` is unchanged: add `.tsx` / `.jsx` to it yourself.
- `impact()`: JS/TS `new Foo()` (`new_expression`) now counts as a confirmed call of `Foo` — a class only ever constructed read as many mentions and zero confirmed callers.
- The chunker never freed its tree-sitter trees (`tree.delete()`): they live on the WASM heap, which the GC does not reclaim. About 1,100 `callSitesOf` calls on a 175 KB file grew the heap to ~2 GB and the runtime hit `Aborted()`; every later call then silently returned no call sites — an UNDER-count of `impact()` callers. All parse sites now free their trees; 5,000 calls hold at ~120 MB.

### Added

- `impact()`: `importedBy` — repo-relative files that import the symbol (called or not, incl. via a barrel alias), sorted, def file excluded; it reads the import graph too, so namespace, module-object (`const m = require()`), default and renamed importers are listed. CLI prints `imported-by` lines (capped like `called-by`); the MCP tool returns it in the result.
- `impact(symbol, { file })` / `litectx impact <symbol> --file <path>` / MCP `file`: assess one of several same-name definitions. Callers stay name-based (never dropped); a hedge names the other definitions. Several definitions without `file` get the same kind of hedge.
- `impact()`: a hedge names files that failed to parse during caller confirmation (`N file(s) couldn't be parsed (…) — their mentions are counted but calls not confirmed`).
- Pre-edit hook (`integrations/claude/pre-edit-impact.mjs`) also runs on `MultiEdit` and on `Write` over an existing file (the symbols the new content changes or removes). It shows up to 3 symbols, highest blast radius first, with their `imported-by` files. It assesses at most 9 symbols for `Edit`/`MultiEdit` and 8 for `Write` and names the ones past that as not checked; a checked symbol ranked past the 3 is named when it has a reference or a mention, or sits on the first line of an `old_string`. If the check itself fails, e.g. no `rg`, it says so and why. `litectx setup` now installs the matcher `Edit|MultiEdit|Write` and upgrades an older `Edit`-only entry in place (a group shared with another hook is split, leaving that hook's matcher untouched). `litectx status` label updated.
- `impact()`: one hedge now explains mentions that are counted but not confirmed as calls, by kind (`8 mention(s) couldn't be confirmed as calls: 5 passed as a value, 3 string key — counted, not dropped (§7.2); plus 4 import/export mention(s), also counted (not counted: 40 in comments/strings)`), also when other callers were confirmed. CommonJS and `export default` export lines are labelled `export`, not "passed as a value"; import/export lines are worded apart from unconfirmed calls.

### Docs

- `litectx.context.md`: the `writeGate` docs warn that bareguard ≥ 0.40 has closed defaults — a Gate without `"memory.write"` in `tools.allowlist` (and no `humanChannel`) denies every `remember()` with `WriteDeniedError`.
- `litectx.context.md` / `primitives.json`: `lc.indexed` throws after `close()` (they said it never throws); how re-adding an already listed folder behaves in the search page.

### Internal (validation — `poc/` + CI; not part of the shipped package)

- `poc/write-gate-emitter-poc.mjs`: the F5 redact check now tests litectx's own `WriteAudit` (ships no secret patterns; a host redactor keeps a secret out of the audit line) instead of assuming bareguard's `redact()` has no built-in patterns — it has had `sk-`/`Bearer` defaults since bareguard 0.10.0. 14/14 against bareguard 0.41.0.

## [0.43.1] - 2026-11-23

### Docs

- README: the suite section is now a short map of the bare suite (Hands / Rails / Apps) plus what this pairs well with, linking the full list on github.com/hamr0.

## [0.43.0] - 2026-11-08

### Added

- **`litectx ui` file view shows `.md` files formatted** (headings, lists, code, tables, links, `#anchor` links), with a `formatted | lines` switch; `lines` (`/view?p=…&raw=1`) is the numbered-lines view as before. Other file types are unchanged. Routed by file extension. Raw HTML in a markdown file stays visible as escaped text (blocks that are only HTML are dimmed), and only `http(s)://`, `#anchor` and relative links become links. The search range highlight works in both modes. The formatted view has a left line-number gutter (the source line each block, list item and table row starts on). YAML front matter is shown dimmed as text. Heading `#anchor` ids are never empty or repeated. Table cells keep `|` inside code spans and honour `\|`. Bold and italic carry across wrapped list lines, and indented tables render.

### Fixed

- **The formatted view cannot be frozen by a hostile or odd `.md` file.** The renderer is linear on every input, with no size or time cap: a 2 MB file of `[` went from 13.7 s to 20 ms, 200 KB of nested lists from 15.6 s to about 0.2 s, and a table divider with a long whitespace run is no longer quadratic. Output is identical on real docs, except that spans over 1000 characters regain their styling.
- **A link beginning `/\` no longer navigates off-site.** Browsers read `/\evil.com` as `//evil.com`; any link containing a backslash is now refused.

### Changed

- **The first `index()` after upgrading does one full re-index.** The index self-heal stamp is a hash of the top-level `src/*.js`, and `src/store.js` changed (comment-only), so the stamp differs. Nothing is lost; searches work as before once it finishes.

## [0.42.0] - 2026-11-04

### Added

- **`recall({ pathPrefixes })`** restricts `code`/`doc` hits to given folders (whole path segments, applied before the result cut). API-only; ignored for `fact`/`episode`. Use it to search inside one repo of a multi-repo index.

### Fixed

- **The search page's repo filter no longer drops a repo's hits.** In all-repos mode it filtered after recall had already cut the list, so a repo whose hits ranked past the cut came back empty ("readme" in one repo: 0 rows, now 10). The filter now runs inside the search.
- **`litectx start` no longer gives up on a big folder.** The page now answers before its first index pass begins; that pass used to block the page for 10-20 s on a large multi-repo folder, past the 15 s start limit.
- **A re-index of a big multi-repo folder starts answering sooner.** Git history is now read only for the repos that have a changed file, not all of them (about 5 s to about 1 s before the first pause on a 48-repo folder).

## [0.41.1] - 2026-11-04

### Changed

- **Dependencies:** the optional peer / dev range for `@huggingface/transformers` is raised to `^4.3.2` (from the Dependabot update). Transitive bumps: protobufjs 7.6.6, sharp 0.35.5, @xmldom/xmldom 0.8.15, adm-zip 0.6.1.
- **The search page no longer recounts files on every refresh.** The file count is cached and refreshed after each index pass.

### Fixed

- **One folder is one source in the search page.** Adding a folder that is already a source under a new name is refused with "already added as <name>"; a trailing slash or a symlink counts as the same folder. The add form shows that message and stays open.
- **Configs that already hold two entries for one folder heal on start.** The selected entry is kept, and no index is deleted.
- **Removing a source never deletes an index that another source still uses.**
- **The source dropdown stays usable during an index pass** (switching mid-pass was already safe; only the page locked the select).
- **The source dropdown no longer closes under you on status refreshes.** The progress label updates in place, and a pending pick stays shown while the switch happens.

## [0.41.0] - 2026-10-31

### Added

- **`lc.indexed`** (getter): `true` when the database has a stored index stamp or any indexed-file row; written memory alone is not an index. It is a read that creates nothing, and it is listed in `primitives.json`. `recall`'s return is unchanged.
- **MCP "not indexed yet" note**: `recall`, `get` and `impact` on a folder that is not indexed add a second text block saying so; the first block stays the plain answer.
- **Menu pick 4 (index) starts from the current folder and asks first.** A folder with no index shows its file count and a rough time, then `y` / another folder / `q`; a folder that is already indexed asks whether to update it. An index with 0 files counts as no index. `litectx index` is unchanged.
- **Two-line menu banner**: `here:` is this folder's index, `page:` is the folder the search page has open (a running page shows its folder, mode and file count; a stopped one shows the saved folder and mode, without a file count, since counting copies the whole db when no writer is live).

### Changed

- **`index.db` is created on the first write, not by `new LiteCtx`.** Constructing a `LiteCtx` no longer creates `.litectx/`; reads on a missing db answer as an empty store and create nothing. The file and folder appear on the first write. A directory that cannot be written now fails at the first write instead of at construction. `:memory:` and existing files open as before.
- **MCP warm-on-boot skips the home directory.** When the served root is the home directory no background index pass starts, and one stderr line says why; every other root warms as before.
- `litectx start` and menu 1 / 3 print which folder they are opening before waiting.

### Fixed

- **Ctrl+C works during a menu index** (the prompt is closed before indexing starts).
- **`litectx stop` stops a page that `start` is still waiting for**, not only a page that is already answering.
- **A failed lazy creation of `index.db` keeps the store lazy**, so every later write throws instead of silently landing in the in-memory stand-in and vanishing.

## [0.40.0] - 2026-10-30

### Added

- **`litectx restart`** (menu 3): stops every running search page, then starts one; same output and failures as `stop` and `start`, and nothing is started if a page could not be stopped.
- **`litectx update`** (menu 7): the only command that checks npm, and only when you run it; the one other network use is the optional embeddings tier fetching its model once on first use. Asks the npm registry for the newest version (5 s deadline); on a newer one and a `y` it runs `npm install -g --prefix <prefix> litectx@latest`, with the prefix taken from where the running litectx lives. Not a global install, or no terminal: it prints the command / advice and installs nothing. A running page or MCP server keeps the old code until restarted.
- **Online / offline label** at the far right of the search page's title line: `● online` (green) when the server answers (any HTTP reply, even an error), `● offline` (red) when a request is rejected. The status poll now never stops: it ticks every 10 s when idle (state only), 1.5 s during a pass, 3 s while unreachable, so the label turns red within about 10 s of the server dying and green again by itself, with no reload and no error banner.
- The menu is now `1 start 2 stop 3 restart 4 index 5 setup 6 status 7 update q quit`, with `q` coloured like the other keys.

### Fixed

- `status`, `stop`, `restart` and `start` now wait up to 10s for a page to answer (was 1.5s), so a busy page (a loaded machine, a long first index) is no longer reported as not running, skipped by `stop`, or joined by a second page; `start`'s readiness check keeps its 1.5s attempts.

## [0.39.1] - 2026-10-24

### Changed

- **`litectx start`**: when the page outlasts the 15s wait, the error now says it is still starting (a big folder or a busy computer can take longer) and to run `litectx start` again, instead of only "did not answer".

## [0.39.0] - 2026-10-24

### Added

- **Pages registry.** Every `litectx ui` process writes `~/.litectx/pages/<pid>.json` once listening and removes it on exit; `/api/sources` gains a `pid` field (additive).

### Changed

- **One search page at a time.** `litectx start` (and menu option 1) with any litectx page already live — its own or a foreground `litectx ui`, found through the pages registry `~/.litectx/pages/<pid>.json` (every `litectx ui` process writes it once listening and removes it on exit, so a foreground `litectx ui --port <any>` is seen on any port; the pid file and the 20-port fallback range still find pages from an older litectx) — starts nothing: it prints `already live: <url> — source <name> (<path>), pid <pid>`, opens the browser on it, and adds `to search <path>, run litectx stop first` when you passed a different path. A foreground `litectx ui` with a page live prints the same line and exits 1. `litectx stop` (and menu option 2) now stops every live page, one `stopped <url> (pid N)` line each (`no search page running` when none; exit 1 plus `kill -9 <pid>` if one will not exit). The status line shows `(+N more — run litectx stop)` if several are live, and so does the end of `litectx start`'s output. `/api/sources` gains `pid` (additive).

### Fixed

- **`litectx ui`**: switching the active source while a search was waiting on its query embed closed the database under it (a 500, "The database connection is not open"). The old source's handles now close once its in-flight searches (and any index pass) end.
- **`litectx start` / `litectx ui`**: two started at the same moment could both pass the "is a page live?" check and both launch. The check-and-start now runs under an exclusive lock (`~/.litectx/start.lock`, created atomically with its content, stale after a dead pid or the start timeout; a stale lock is taken over atomically, so two waiters cannot delete each other's fresh lock, and the holder re-checks it still owns the lock just before spawning); the loser reports `already live`.
- **`litectx ui`**: a POST body over the 64 KiB cap now gets a real `413 body too large` (the connection was reset, so the page showed "Failed to fetch").
- **`litectx ui`**: `/view?p=<file>` without `s`/`e` no longer highlights line 1 and prints `lines 1–1`; with no range it shows the plain file.
- **`litectx ui`**: the CSP adds `frame-ancestors 'none'`, so another site can no longer frame the page (clickjacking "remove"/"cancel"/"open in PyCharm").
- **`litectx setup`**: a `~/.claude/settings.json` whose `hooks` (or a hook event) is the wrong type now stops with `… nothing was changed` instead of a raw `TypeError`.

## [0.38.0] — 2026-10-24

### Added

- **One `litectx` command from anywhere.** Bare `litectx` on a terminal shows a coloured status block and a numbered menu (start/stop the search page, index a folder, set up Claude, status) — one choice, then it runs and exits; without a terminal it still prints usage. New subcommands: `litectx start [path] [--port N] [--embeddings] [--no-open]` (search page in the background, pid file and log in `~/.litectx/`, opens the browser), `litectx stop` (signals only a live `litectx ui` process), `litectx setup [--remove] [--dev]` (MCP server user-scope through the `claude` CLI plus the SessionStart and PreToolUse hooks merged into `~/.claude/settings.json`; idempotent, backs the file up first, aborts on malformed JSON) and `litectx status [path]` (read-only). `litectx setup` run from a git checkout never wires the working tree: it redirects to the installed `litectx` on PATH (asks `[Y/n]` on a terminal) or refuses with `npm i -g litectx`; `--dev` wires the checkout on purpose, `--remove` works anywhere. Colour only on a terminal (`NO_COLOR` honoured). `litectx index` with no path on a terminal asks for a folder (no default; blank twice exits 1) and prints the generic MCP registration snippet afterwards. `litectx ui` keeps its behaviour, except that with no `--port` (and for `start`) a taken 4747 now falls back to the next free port (up to 20 tries); an explicit `--port` that is taken is still an error.
- **`index({ onProgress })`**: `onProgress({ done, total })` is called once with `done: 0` and after each file is chunked. `litectx ui` shows it in the busy label ("building index: 2,100 of 7,244 files").

### Changed

- **Cold builds commit in batches** (~500 files, internal constant). A first build of a large tree used to land in one transaction at the very end, so a concurrent reader (the `litectx ui` page, another process) saw nothing for the whole pass (36 s to minutes on ~7,000 files); results now fill in as it runs. A rebuild over an existing index is unchanged (one atomic transaction), as is a `paths`-scoped pass (never batched). A batched build holds the negated stamp until its last batch commits, so a cancelled build keeps what it committed and the next `index()` finishes the rest incrementally rather than starting over. The finished index is identical to an unbatched one.

### Fixed

- **`litectx setup` / `--remove` no longer touch a user's own hooks.** A hook counted as litectx's if its command merely contained `warm-index.sh` or `pre-edit-impact.mjs`; now the command must run `<pkg>/integrations/claude/<script>` where `<pkg>` is a litectx package (its `package.json` names `litectx`, or, for a stale path whose install is gone, the directory is called `litectx`).
- **`litectx index ~/proj`** expands `~` (typed at the prompt too), and a folder that does not exist (or is a file) now prints `no such folder: <path>` and exits 1 instead of creating `<cwd>/~/proj/.litectx/`.
- **`litectx status`** shows `index: incomplete — a build is running or was stopped; run litectx index` when a cold build is in progress or was cut short (Ctrl+C / crash). `impact()` adds a first hedge to its result in that state ("index is incomplete … caller counts may be under-counted; run index") so a low reading is never taken as safe; the result shape is unchanged.

## [0.37.0] — 2026-10-23

### Added

- **`LiteCtxConfig.childRepos`** (default `false`): `root` is a folder of git repos rather than a repo. `index()` reads the tracked files (`git ls-files`) of every repo one level down, with paths prefixed by the repo name (`rwxmap/README.md`). Untracked files, loose files at `root`, non-repo directories and repos nested deeper are never read. Git metadata and `pathspecs` follow the prefix (a pathspec whose first segment is a repo name scopes to that repo). The combined index lives at `<root>/.litectx/index.db`.
- **`litectx ui [path] [--port N] [--embeddings]`**: a localhost search page for a person (results, not answers). Serves on `127.0.0.1:4747`, no new dependencies. A source is a `{name, path}` pair kept in `~/.litectx/ui.json` (override with `LITECTX_UI_CONFIG`); a path with `.git` opens in one-repo mode (that repo's own index, shared with agents), a folder of repos in all-repos mode (`childRepos`). One `recall` over docs and code, interleaved by rank, with one entry per file ("+N more sections"), old/tests last, filters (docs/code, extension, repo, folder), a table/roomy view, a side view with open-in-browser and open-in-PyCharm links, and a click log (`ui-log.jsonl` beside the settings file). Embeddings are off unless `--embeddings` or the "meaning" toggle. Guards: loopback bind, `Host` allow-list, `Origin` check on POST/DELETE, `/view` serves only indexed files and is confined to the source root by real path, HTML-escaped output, a strict CSP.

- **`index({ signal })`**: pass an `AbortSignal` to stop a long pass. Checked between files while chunking and between embeds. An aborted pass resolves with `aborted: true` (new `IndexResult` fields `aborted`, `embedded`, `embedPending`). Embeddings are now written file by file AFTER the single atomic keyword-index commit (through the existing backfill) instead of inside it, so an abort or crash mid-embed keeps the complete keyword index and every vector so far, and the next pass embeds only what is missing. The final index of an uninterrupted pass is byte-identical to before (nodes, chunks, vectors). Consequence: vectors now LAG the keyword index. After the commit a file is keyword-only (BM25) until it is embedded: during a `force` or stale-stamp rebuild for the whole embed phase, and a file changed between the pass's read and its embed until the next pass (a vector computed from the superseded content is dropped, not written). `embedPending` is also non-zero when the embedder is unavailable, not only when aborted.
- **`litectx ui`: cancel.** The running re-index / meaning chip becomes "cancel re-index" / "cancel meaning" (`POST /api/cancel`); meaning stays on and the page says how much was embedded.

### Fixed

- **Indexing no longer runs a repo's git config.** Every `git` call passes `-c core.fsmonitor=false`: a repo whose `.git/config` sets `core.fsmonitor=<program>` made `git ls-files` run that program, and `childRepos` / `litectx ui <folder>` run git in every repo in the folder.
- **`litectx ui`: the page answers during a cold first index.** The re-index ran without yielding, so a first index of a large folder (about 7,000 files, ~2 min) held the event loop and no request was served until it ended. The pass now yields between files.
- **`litectx ui`: toggling meaning (or switching away and back) no longer runs two passes on one database.** The old pass was aborted but kept finishing its in-flight embed (up to ~2 s) while the new pass started. A new pass now waits for the previous source's pass to end (cut short by cancel / Ctrl+C, so closing stays prompt).
- **Embeddings: a slow embed no longer overwrites a newer vector.** With embeds running after the keyword-index commit, process A could embed a file's old body (~2 s) while process B re-indexed the changed file and stored the new body's vector; A's late write then replaced B's, and since the file hash matched, nothing healed it. The vector write (`putEmbeddings` / `putSectionEmbeddings`) now lands only if the file's indexed hash is still the one embedded, in one SQL statement; a dropped write leaves the file vectorless and the next pass re-embeds it.
- **`litectx ui`: the side view appears right across from the result you click.** It sat at the top of a long list, off-screen after scrolling down; it now stays in the viewport (sticky) while the list scrolls, and the page does not move on click.
- **`litectx ui`: the roomy view shows the same results as the table view** (it was capped at the top 5), just bigger.
- **`litectx ui`: a focused top-bar chip (e.g. "cancel re-index") keeps focus while a pass runs.** The status poll rebuilt the whole top bar every 1.5 s, dropping keyboard focus and replacing the button under a click. The bar is now left alone when nothing visible changed except the elapsed seconds.
- **`litectx ui`: Ctrl+C now stops it at once, even during a long first build, and keeps the work done.** Shutdown used to wait for the whole running index/meaning pass (about 15 minutes on a 7,000-file source). It now aborts the pass (after at most one in-flight embed) and exits.
- **`litectx ui`: removing a source no longer shows "removing …" until the next source's pass ends.** The label is dropped when the remove call returns; a pass started for the next source shows as its own "re-indexing…".
- **`litectx ui`: typing a repo name no longer gets cut off.** Any rebuild of the filter line (the status poll while an index pass runs, a search reply) replaced the repo box, dropping what you had typed and closing the suggestions. The box is now kept across rebuilds, with its text, caret, focus and open list.
- **`litectx ui`: filter line cleanup.** The `│` separators are gone (groups are set apart by spacing); the docs/code chips start deselected and act as a filter (none = search both, click one = only that kind; `✕ clear` resets them; old URL hashes still load). While a meaning build is running, searches use keywords only instead of waiting ~2 s behind the in-flight embed, and the page says so.
- **`litectx ui`: "open in PyCharm" now works without a registered `pycharm://` URL handler.** The button POSTs `/api/open` and the server launches the editor (`--line N <abs path>`, detached, no shell) for an indexed file of the active source; the launcher is the `editor` field of `ui.json` or auto-detected, with a clear error if none is found. The filter line has a fixed control order, and a `×` in the search box clears the query only.

- **`litectx ui`: naming a repo buried its docs behind its code.** Results were interleaved doc/code by global rank before the repo filter ran, so a repo's code held early slots and its docs late ones. The filter now runs first, then the interleave (a doc-heavy query naming a repo went from rank 54 to 7 for the repo's README in the investigated case).
- **`litectx ui`: picked repos reset on every new search.** Repos picked by hand now stay until removed (✕) or cleared; repo names typed in the query are added, not substituting. New `✕ clear` on the filter line resets repos, docs/code, type, folder and old/tests last (the query stays).
- **`litectx ui`: buttons now respond instantly.** re-index, meaning, source switch/add/remove show a busy state (spinner, label, elapsed seconds; static under reduced motion) at click time, and the result ("+3 ~1 -0 · 2.1 s") when the pass ends. If the optional peer `@huggingface/transformers` is missing, the page says so instead of silently showing "meaning: on" while searching by keywords only.
- **`litectx ui`: Back from "open full file" returned to an empty page.** The search (query, repos, docs/code, type, folder, old/tests last, view, open side view) now lives in the URL hash, so Back, reload and a bookmark restore it, scroll position included; "open full file" opens in the same tab. Repo-picker suggestions highlight the typed text.
- **Tracked files with non-ASCII names were silently never indexed.** `git ls-files` C-quotes such names (`"Cr\303\250me.md"`), which matches no file on disk. The file list now uses `ls-files -z`, and the git-activity pass uses `git log -z`, so names containing `"`, `\`, tab or newline keep their git metadata too.
- **`childRepos`: a repo whose `git ls-files` fails no longer makes its files read as deleted.** It is reported in the new `IndexResult.skipped` (`{repo, error}`), its indexed entries are kept, and the CLI/UI print a warning. Symlinked directories are no longer treated as repos (a symlink to a repo was indexed twice). A leading `./` on a pathspec is normalized before routing. Repos named like noise dirs or hidden names stay skipped (documented).

### Changed

- **`recall()` is ~6-10x faster on large indexes, output unchanged.** Chunk localization (`attachChunks`) re-tokenized every chunk of every returned file on every search; it now checks each query term against the chunk text directly (`hasToken`, exact same answer as `splitIdent`). Measured on a 1,830-file / 8-repo index: a two-kind `n=60` recall went from median 164 ms to 17 ms; 120 varied recalls dumped before and after are byte-identical.


## [0.36.0] — 2026-10-11

### Changed

- **Breaking-ish: `promotionCandidates` / `promotions` now count distinct recall→fetch cycles**, not recall appearances. An episode counts once per recall that is followed by a `get` of it: each recall counts at most once, a fetch with no earlier recall counts nothing, and `recall({ body: true })` counts as a fetch for fact/episode hits returned with a body. `hits` values are lower than before. **Upgrading from 0.35.0 or earlier: counts are not backfilled** — episodes that qualified on recall count alone drop out until they are recalled and then fetched again. The threshold (10), `reviewCandidates`, `recallCount`, `use` and ranking are unchanged. Counted in one ordered pass, so busy episodes stay fast.
- **MCP `recall` description** now states that `keyword` means the hit matched the keyword (FTS) index, including id/path tokens and stemmed forms.

### Added

- **`get(path, { startLine, endLine })` serves an exact run of 2+ adjacent whole markdown sections.** The range must start on one section's first line and end on another's last line, with no gaps; the sections come back joined. Code files and ranges that cut into a section still return `null`; the same staleness check applies (`StalePointerError` on drift). Works through the CLI `--lines` and MCP `get`.
- `recall({ body: true })` now also writes a `fetch` log row for fact/episode hits returned with a body (this feeds the cycle count above).

## [0.35.0] — 2026-10-10

### Changed

- **Breaking-ish: `score` values changed.** `recall()` hits now carry the value the list is ordered by. With embeddings on, `score` was the pre-fusion BM25 while the list was ordered by the fused value, so printed scores could contradict the order; now `score` is the fused value. `score` is scaled per query: the weakest BM25 hit scores 0 and a lone hit scores 1 (with embeddings on, a lone hit scores 1 plus the embed weight). With embeddings off, single-hit and fact/episode lists used to return raw BM25 (a lone top hit could print 0.00); every kind is now scaled the same way. Ordering is unchanged (benches byte-identical). **Never filter on `score` or `score > 0`**: in BM25-only mode the weakest hit scores 0, and with embeddings on a meaning-only nominee scores above 0. Use `keyword` (below).

### Added

- **`Hit.keyword` (boolean) on `recall()` hits** (single-kind, grouped, scoped, `body: true`, and MCP). `true` = the hit matched the keyword (FTS) index, including id/path tokens and, for fact/episode, stemmed forms. `false` = a meaning-only KNN nominee (fact/episode, embeddings on). With embeddings off it is always `true`. Use `keyword`, not `score > 0`, to tell a word match from a meaning-only hit. Not present on `recentMemory`, `enumerate` or `get`; the `liteCtxAsStore` shape and the CLI line format are unchanged.

### Fixed

- A word-matching fact/episode ranked past the 400-row lexical pool could re-enter as a KNN nominee and read `keyword: false`; it now reads `keyword: true`.

## [0.34.0] — 2026-10-10

### Changed

- **Indexed markdown is now one `doc` row per heading section**, not one row per file. The existing chunker splits at every heading level (`#`..`######`); `index()` and `ingest()` of md both use it. A doc hit carries its section's line range, so `get(path, { startLine, endLine })` fetches just that section. On fresh real questions the right section is in the top 5 for 22/30 (bareloop) and 19/30 (bareagent) questions with embeddings off, 25/30 and 23/30 with them on; whole-file search on the same questions gets 12/30 and 12/30 off, 13/30 and 11/30 on.
- **Per-section embeddings.** With embeddings on, each md section gets its own vector (`doc_sections.vec`); backfill fills vectorless sections. Embeddings only re-rank doc hits — they never nominate doc candidates (KNN nomination stays fact/episode only).
- **Doc rows live in a separate FTS table, `doc_fts`** (same unstemmed tokenizer). The `docs` table is now code-only, so md content no longer perturbs code BM25 statistics (a mixed repo ranks code identically to a code-only one).
- **`.eml`** is ingested as plain text (chunked), like `txt`.
- **`size()` counts files, not rows.** An indexed md file counts once however many heading sections it has; written memory (docs, blobs, facts, episodes) counts one per row.
- **README rewritten around three questions** (what breaks if I change this, where in the docs is this decided, what did we learn last time) with the honest docs-search claim.
- **Doc/JSDoc fixes that change `primitives.json`:** the `impact` example now shows the `'medium'` risk bucket, the `summaryWindow` example uses the real option `summaryKeep` (was `keepRecent`), and `ingest`'s `@when` lists `eml`; the scoped `forget` entry notes it also reaches the tenant's own docs.
- **Docs wording corrected.** README, `litectx.context.md` and the MCP `recall` description no longer imply doc/code recall "finds by meaning": it is word-gated (a hit must share a query word), embeddings only re-rank (they nominate for fact/episode memory only). Added the measured docs-search result (pre-registered, 24 questions, about 50 and about 1,500 docs: as good or better than grep alone at roughly 25-35% lower cost) and the MCP description now says to use recall to find where to look, then `get` or grep.

### Performance

- **Doc `get`, `remember`, `ingest` and `forget` no longer slow down as the store grows.** `doc_fts.path` is an unindexed FTS5 column, so every lookup or delete by path read every body. Direct docs and blobs now carry their `doc_fts` row number in the `doc_scope` sidecar (`rid`; an indexed md file is found through its `doc_sections` rows) and every lookup, replace and delete goes through it, never a scan. Measured at 100k doc rows, before to after (median ms): `get` of a doc 95 to 0.3, `get` of a missing id 115 to 0.25, `remember` 44 to 0.3, md `ingest` 234 to 3. Cost is now flat from 3k to 100k rows.
- **Indexing code files no longer slows down super-linearly.** Code rows had the same unindexed-path problem: `applyChanges` ran `DELETE FROM docs WHERE path = ?` once per upserted file, and `get` of a missing id or a late-indexed code file scanned the table. Each indexed file now carries its `docs` row number in a new `file_index.code_rowid` column (written in the same transaction as the row; -1 for a doc file) and every delete and lookup goes through it. Cold `index()` of N code files, before to after: 2k 1.7 s to 0.85 s, 8k 14.2 s to 2.9 s, 20k 71 s to 6.8 s (60k: about 49 s, was ~800 s). `get` of a late code file 6.1 to 0.36 ms and of a missing id 6.4 to 0.26 ms at 20k. Results are unchanged. Opening an older database adds the column and backfills it once; a row still without a pointer falls back to the scan and records it. A pass that changes one file in a big repo is not faster (210 ms at 20k): that cost is the file walk, not this scan.
- **Doc `recall` joins its scope/expiry fence by row number** and reads path/kind/format only for the winning rows (and skips the import-edge lookup, which a doc never has): 100k rows 37 to 14 ms, with `body: true` 187 to 16 ms. Results are unchanged (360 returned objects compared against the previous build, 0 differ).
- `recall({ body: true })` reads and hashes each file once per call, however many hits land in it.
- Opening an existing database does a one-time backfill of `doc_scope.rid` (about 100 ms at 100k doc rows); a second open is a no-op.
- An older litectx writing to the same database (which does not know `rid`) stays safe: a row it leaves without a pointer is repaired on the next lookup or search, before the scope fence runs, so it never reads as shared. A separate index table was tried and rejected because an older writer leaves it stale, which let one tenant read another's doc in a test.

### Fixed

- **A customer uploading a file with the same name as a shared knowledge-base file or another tenant's file deleted it.** Direct docs (`remember(..., { kind: 'doc' })`, `ingest()`, blobs) now have their OWN key namespace, in both tiers: `scope\x1Eid` for a scoped doc and `\x1Eid` for a global one (the fact/episode keys `owner\x1Fid` / bare id are unchanged, and no fact is migrated). Scoped `forget({ id })` / `{ idPrefix }` now also deletes that tenant's own written/ingested docs (tenant-exact; never the stash).
- **A doc and a fact with the same id no longer share storage.** Before, they shared `mem_text`/`mem_meta`/`mem_embeddings`/`recall_log` rows (within one tenant, and in the global tier since before 0.34.0): a doc recall returned the fact's body and forgetting the fact deleted the doc. Fixed by the doc key namespace above. `\x1E` (as well as `\x1F`) is now rejected in a caller id or scope on write.
- **Opening a database where a tenant (or the global tier) had a doc and a fact with the same id threw `UNIQUE constraint failed` on every open**, and so did a db written by a mix of versions. The migration now copies a shared sidecar to the doc key while a fact still owns the old key (otherwise moves it), replaces an existing doc target with the migrated row (the old-shape row can only be the newer write), never throws on a collision, and is idempotent.
- **Indexed markdown dropped by the `doc_fts` migration was never re-indexed by a consumer that only runs `index({ paths })`.** The migration now invalidates those files' `file_index` entries (never deletes them), so a partial pass re-chunks them.

### Upgrade

- Migrations run automatically on open: rows move to `doc_fts`, every direct doc is re-keyed into the doc key namespace (from bare ids on 0.33.x, or from `scope\x1Fid` on a pre-release 0.34.0 build), and a one-time full index rebuild is forced.
- **The first `index()` after upgrading rebuilds everything.** Measured cold with embeddings on: bareloop ~146 s (vs ~6 s no-change), bareagent ~42 s; the db grew 7.6 to 12.4 MB on bareloop. Afterwards only changed files re-embed.
- **Indexed markdown is not searchable until that full `index()` completes.** Before it, `recall({ kind: 'doc' })` returns `[]` for indexed md, with no error; a `paths`-scoped `index()` restores only the files it names.

### Known limits

- (a) A tenant `get(x)` returns a shared fact `x` before the tenant's own doc `x`. Fix if a consumer writes facts and docs that share ids.
- (b) Legacy ids containing the `\x1E` character (allowed before 0.34.0) are not decoded correctly. Fix if a consumer reports such ids.
- (c) On databases from before 0.34.0, a shared doc and a shared fact with the same id kept only the last-written text (they shared one `mem_text` row). Fix (recover the text from the search copy) if a consumer reports it.
- (d) The one-time upgrade of a store created before 0.34.0 re-keys each written/ingested doc one at a time, so a store with many direct docs opens slowly the first time (measured ~2 min at 10k direct docs in a 100k-row store; later opens are instant). Fix (re-key in one set-based pass) when a real store with many direct docs needs upgrading.
- Unchanged: an unscoped non-strict `get(id)` when several tenants share an id returns the shared/global row if one exists, else the first tenant row in path order.

## [0.33.3] — 2026-09-28

### Docs

- **README's active-decay-memory paragraph now names only bareloop as the consumer leaning on it today.** fwdloop was dropped from that sentence — it depends on litectx (`^0.32.0`) and does dynamically `import()` it, but as of this writing that import path isn't exercised in a running fwdloop workflow, so naming it as a current consumer overstated the relationship. Not a claim that fwdloop is unrelated to litectx, just that it isn't live yet.

### Fixed

- **litectx's primitives generator is now the shared core used by bare-agent and bareguard**, vendored byte-identically (bare-agent `da2ecd8`) and pinned by sha256 in `scripts/primitives-core.hashes.json` — a test fails on any local edit to the vendored files. Repo-specific parts (source roots, category inference, method-receiver names) live in `primitives.config.mjs`. It now rejects, with a named error, instead of silently truncating or overwriting: a `@when`/`@fails`/`@category`/`@name`/`@signature` body that spans more than one line; an unknown tag inside a `@when` block; any line inside `@example` that starts with `@` (`@example` must be the last tag in a block); an indented `@`-led line outside `@example`; and two `@when` blocks resolving to the same catalog name. The old per-repo parser dropped wrapped tag text and truncated examples at `@`-lines while `check:primitives` still passed, because it compared against its own (equally truncated) output — the same bug had already shipped a truncated entry in a sibling package. Latent in litectx: `primitives.json` is byte-identical; no source changes. Build/test only, no runtime change.

## [0.33.2] — 2026-09-27

### Docs

- **README streamlined (155→86 lines).** Rewritten around two cores framed by
  who needs them (active-decay memory for long-running workflows; the
  context-engineering toolkit for harnesses/arbiters/judges), a "Start here"
  section (MCP client / your own loop / AI agent), a condensed one-line
  component map, and a shorter proof section. Runnable recipes stay covered by
  `litectx.context.md`, unlinked verbatim code removed from the README itself.
- **README "For AI agents" primitives.json quick-menu** — added a "Start
  here" entry pointing tool-calling agents at `primitives.json`
  (`unpkg.com/litectx/primitives.json`) as the machine-readable menu, on to
  `litectx.context.md` and the docs for depth.

### Fixed

- **A broken `exports` map now fails the test suite with a clear, named message instead of a misleading "stale manifest" error.** The primitives completeness suite resolved the public surface by importing the barrel file directly, so a broken `exports` target (a subpath whose file was renamed or removed) surfaced only indirectly — the generator's staleness `--check` would report every primitive as "not found in any exports barrel", pointing at the manifest rather than the real cause. A new test resolves each JS export subpath *through the package name* (Node self-referencing, the exact lookup a consumer's `import 'litectx'` performs), so a broken mapping fails at that assertion with `export subpath "." does not resolve as "litectx" …`. Mirrors the existing `./primitives.json` subpath resolution test. Test/CI only — no runtime or published-artifact change.
- **The publish workflow now fails when `package-lock.json`'s version drifts from `package.json`.** npm writes that field on install, so a release that bumps `package.json` without running one leaves it behind — and nothing caught it: `npm ci` fails when the lockfile's *dependency* entries disagree, but never checks the lockfile's copy of the project's own version. `scripts/check-lockfile.mjs` (`npm run check:lockfile`) compares both places npm writes it and runs in the publish workflow. No lockfile is not a failure.

## [0.33.1] — 2026-09-20

### Fixed

- **`primitives.json` is now importable by subpath.** v0.33.0 shipped the manifest in the `files` whitelist, but the `exports` map defined only `"."`; with an `exports` map present Node blocks every unlisted subpath, so a consumer's `import 'litectx/primitives.json'` (or `require`) failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Added `"./primitives.json": "./primitives.json"` to `exports`. The documented primary path (browsing on unpkg, or reading the file off disk) was unaffected — this only restores the package-subpath import. A regression test asserts the export mapping, verified by installing the packed tarball into a clean project and importing the subpath via both CJS `require` and ESM `import … with { type: 'json' }`.

## [0.33.0] — 2026-09-19

### Added

- **`primitives.json` — a machine-readable manifest of every public primitive, for author-time discovery.** A developer can browse `unpkg.com/litectx/primitives.json` to see every callable verb — its `when` (when to reach for it), `import`, `signature`, `fails`, and a runnable `example` — without installing the package. A primitive is any exported symbol *or documented method of an exported class* whose JSDoc carries an `@when` tag; the manifest is generated from that JSDoc (`npm run build:primitives`), so it can never drift from the code. `prepublishOnly` regenerates the manifest so a stale file can never reach the tarball; a `check:primitives` staleness gate runs in CI and as part of `npm test` (failing if the committed file diverges from the JSDoc), and a completeness test fails if any new public verb is neither manifested nor explicitly excluded (with a documented reason). The manifest is deliberately version-less — `package.json` beside it carries the authoritative version. `primitives.json` is added to the npm `files` whitelist; the generator (`scripts/gen-primitives.mjs`) is repo-only dev tooling. Ported from bareagent's generator and extended for litectx's class-method surface — the shape is uniform across the bare\* kits, so a tool can read all of them identically. The generator, the manifest schema, the `@when`/`@fails`/`@example` conventions, and the completeness contract are all shipped.

- **Publish workflow gates on the types being usable BY AN ADOPTER, not just internally.** `npm run typecheck` (`tsc --noEmit`) checks the *source*; it cannot see the generated `.d.ts` as an adopter resolves it from inside `node_modules`, which is the one thing consumers actually get. The publish workflow now packs the tarball, installs it into a clean consumer project, and compiles a quickstart against it, so a release whose published types are broken cannot reach the registry.  The consumer pins `@types/node` to the major this package builds against instead of floating to the newest, so a stricter DefinitelyTyped release cannot turn the publish gate red for reasons unrelated to the commit being published. Verified locally: the quickstart compiles green against a packed tarball, and a deliberately broken dereference fails it. CI only — no runtime or published-artifact change.

### Changed

- **Docs reorganised into a flat `docs/product/` layout with a generated whole-corpus index.** The numbered `docs/{01-product,02-engineering,03-usage,plans}` folders were flattened into `docs/product/` (history preserved via `git mv`, inbound links rewritten), and the 2,968-line PRD was split into a core `docs/product/litectx-prd.md` plus six themed reference pages under `docs/wiki/` (public API, recall engine, impact/edges, CE primitives, build order, and the CE-Tree appendix), each carrying line citations back to the source. The original PRD is archived byte-identical under `docs/archive/`. A generated `docs/index.md` now maps the whole corpus. Repo-only — none of these paths ship in the npm `files` whitelist, so there is no runtime or published-artifact change.

### Removed

- **Removed the stale `docs/00-context/` directory.** Its substantive contents (`ce-tree.md`, `ce-flow.md`, `ctx-ifra.md`) were folded into `build-studies.md` and the PRD on 2026-06-13; only a now-redundant `README.md` index for that directory remained. Repo-only.

### Fixed

- **Adopter type-check gate no longer runs dependency install scripts next to the publish credential.** The gate installs the packed tarball into a throwaway consumer project, and that install ran inside the job holding `id-token: write` — the OIDC credential that can publish this package — with install scripts enabled, so any install script in the tarball's transitive dependency tree executed beside a live publish capability. Now `--ignore-scripts`. The gate only ever runs `tsc`, which reads `.d.ts` and nothing else, so nothing needs building: verified on a native-addon package that the addon is *not* compiled and the type check still passes green, while a broken dereference still fails it. `typescript` is also pinned to `@5` for the same reason `@types/node` is pinned — an unpinned compiler silently becomes a new major and fails the gate on its own schedule rather than on the commit's merits. CI only — no runtime or published-artifact change.
- **Restored the ripgrep install step to the publish workflow.** `impact()` shells out to ripgrep (`rg -w`) as a runtime dependency, and `npm test` runs before publishing — the step was dropped when the workflow was regenerated from the template, so the pre-publish suite would have run without `rg` present. `ci.yml` was unaffected and kept its copy.

## [0.32.0] — 2026-07-31

### Fixed
- **A missing `ripgrep` no longer reads as "0 callers, risk low".** `impact()`'s caller sweep shells
  out to `rg`; when `rg` was absent from `PATH`, the spawn failure was swallowed into the same empty
  result as a genuine "no matches", so a symbol with real callers reported **`refCount 0 / risk low`** —
  the §7.2 false isolation the view's own contract names as the *one dangerous error*, documented but
  never detected. `impact()` now **throws `RipgrepMissingError`** (`.code = "RIPGREP_MISSING"`, a new
  export) rather than under-count silently. Both sweeps route through one guard that distinguishes *rg
  never ran* (a spawn failure — missing / not-executable / broken-`PATH` / sandbox-blocked, keyed off
  Node's `spawnSync` error marker, not a narrow errno list) from rg **running** and exiting 1 ("no
  matches"), crashing, or being killed for output overflow — those stay valid-empty/salvage results, so
  a genuinely-isolated symbol still returns its hedged low-risk verdict, byte-identically. The CLI prints
  the recovery message; the MCP tool returns it as an `isError` result. `recall()`/`index()`/`get()`
  never use `rg` and are unaffected. (Resolves bareloop upstream ask **LC-5**.)

## [0.31.1] — 2026-07-28

### Fixed
- **A scoped `force` pass (`index({ force: true, paths: […] })`) no longer wipes the whole index.** It
  cleared every file-sourced row while re-inserting only the scoped subset — deleting files outside the
  caller's scope, the one thing a scoped pass promises never to do. The destructive whole-index clear now
  fires only on a whole-index rebuild; a scoped force pass re-chunks its files **in place** (reported as
  `updated`, not `added`) and leaves everything else untouched. Not reachable via the CLI/MCP (neither
  combines `force` with `paths`) — a latent footgun on the library API.
- **Doc recall no longer re-ranks a file `.md` on the wrong vector.** `doc` is the one recall kind whose
  rows span both vector tables (an indexed `.md` in `file_embeddings`, a written doc in `mem_embeddings`),
  and the two can share a path — a `remember(kind:'doc')` whose id equals an indexed `.md`. The semantic
  re-rank read both tables into one path-keyed map, so the written doc's vector silently overwrote the
  file's at cosine time. Each doc candidate is now routed to the vector table its own source names, so a
  file-doc and a same-path written doc each keep their own vector. Completes the 0.31.0 vector-table split
  for the one kind that spans both tables.
- **MCP: a persistently-failing warm-index no longer thrashes.** 0.31.0 made a failed warm-index retry on
  every `initialize`, so a client reconnect loop against a durably-broken index (read-only/full disk,
  corrupt db) drove a full re-chunk on every handshake. The retry is now **bounded** (3 attempts) before
  the server gives up until restart — a transient failure still recovers, a permanent one stops thrashing.

## [0.31.0] — 2026-07-28

### Added
- **`index({ yield: true })` — cooperative event-loop yielding.** `index()` is async but its work
  (tree-sitter chunking, SQLite upserts) is synchronous CPU, so a large or `force` pass held the host
  event loop for its full duration — a co-hosted timer/socket could not fire (on a ~155-file force pass,
  a 100ms host interval fired ~4% of its due ticks). Passing `yield: true` releases the loop between
  per-file parses (via `setImmediate`), so the host breathes: measured ~63% liveness with no single
  block over ~370ms, versus ~4% before. It changes only *when* the CPU runs — the stored index is
  **byte-identical** to the default pass, atomicity of the single `applyChanges` transaction is
  preserved, and a single file's parse plus that transaction remain the (sub-second) residual floor.
  Default `false` keeps today's behaviour exactly. A caller needing full isolation should run the
  instance in its own worker thread. (Resolves bareloop upstream ask **LC-3**.)

### Fixed
- **A `force`/self-heal rebuild is now atomic — a concurrent reader never sees an empty index.** The
  rebuild used to clear the index up front, then sit empty through the whole (seconds-long) chunk loop
  before re-populating. A recall landing there — e.g. the background warm-index (v0.30.0) firing while
  the model queries — returned **zero hits**. The clear is folded into the `applyChanges` transaction, so
  a reader sees the old complete index or the new one, never the gap (and a mid-rebuild crash now rolls
  back to the old index instead of leaving it empty).
- **Written-memory vectors no longer collide with file vectors.** Fact/episode/written-doc embeddings
  shared the `file_embeddings` table keyed by id, which in the single-tenant (global) tier is the bare
  id — indistinguishable from a file path. A `remember()` whose id equalled an indexed file's path
  **overwrote that file's vector** (and a `forget` deleted it), corrupting semantic recall for both.
  Written vectors now live in a separate `mem_embeddings` table; recall reads the table matching the
  kind. Existing indexes migrate their written vectors over automatically on first open.
- **The embeddings backfill skips a file that drifted on disk mid-pass**, rather than pairing a fresh
  vector with the older stored chunk body; the next `index()` re-chunks and re-embeds it consistently.
  Backfilled vectors are now written in a single transaction instead of one autocommit write per file.
- **MCP: a warm-index that fails is retried on the next `initialize`.** The `warmed` flag was set before
  the background pass settled, so a rejected warm-index stranded an empty/stale index until an explicit
  `index` call; it is now reset on failure so exactly one retry fires on reconnect.

## [0.30.0] — 2026-07-15

### Added
- **The MCP server warms its index on boot.** An MCP-only host has no SessionStart hook to build the
  index, so the model could recall against an empty or stale one. The server now kicks a **background**
  `index()` right after the `initialize` handshake — fire-and-forget, so the handshake never waits on it
  and a rejection is logged to stderr (never the JSON-RPC stdout stream). A cold first build is one-time
  per repo; warm boots are a ~ms no-op. Set `LITECTX_NO_WARM_INDEX` to opt out and manage indexing
  yourself.

### Fixed
- **A foreign-version writer poisoning a *subset* of files is now healed.** The whole-index
  `PRAGMA user_version` stamp (0.29.0) catches a version bump of the repo-local litectx, but is blind to
  a *different* writer — an old global CLI, a stale `node_modules` copy — that re-chunks some files with
  its own chunker without ever touching `user_version`. Each node now carries the index-format stamp of
  the litectx that wrote it (additive `nodes.stamp` column, `DEFAULT 0` = the reserved "rebuild me"
  sentinel), so such a file self-identifies and is re-chunked on the next unforced pass — even when its
  bytes are unchanged, because the *boundaries*, not the bytes, are stale. Existing indexes migrate on
  open and re-chunk once.
- **A file indexed while embeddings were OFF now gets its vector on a later ON pass.** The library
  defaults the tier off; the CLI/MCP default it on. A file first indexed off has no vector, and the
  content diff correctly fast-skips it as "unchanged" on the later on pass — so without a backfill,
  semantic recall stayed silently dead on it. `index()` now embeds any indexed-but-vectorless file
  (read + embed only, no re-chunk), idempotently: a warm index backfills nothing.

## [0.29.1] — 2026-07-14

### Fixed
- **The CLI no longer buries a stale-pointer's recovery instruction.** `StalePointerError` is designed
  so its *message is the fix* ("re-run index, then recall") — but a thrown error went through the
  CLI's usage-error path, which appended the whole usage block and column legend. The one line that
  helps you scrolled off under five that don't. A runtime failure now prints the message and nothing
  else; a genuine *usage* error (a malformed `--lines`) still gets the usage block, as it should.
- **`litectx get --lines` no longer dead-ends on a range that isn't a chunk boundary.** It said
  `no chunk at 7-10 in 'auth.js'` and stopped there. It now says where a valid range comes from —
  copy it from what `recall` printed — matching what the MCP surface already told its callers. The
  refusal itself is unchanged: it never widens to the whole file.

Both are CLI-only. The library and MCP surfaces are untouched, and no contract changed.

## [0.29.0] — 2026-07-14

### Added
- **`get(path, { startLine, endLine })` — fetch ONE chunk instead of the whole file.** A recall hit
  points at a *symbol*; this is how you read just that symbol. Pass the hit's `chunk.startLine` /
  `chunk.endLine` back to `get` and `text` is that chunk's body alone. Because a chunk starts at its
  doc-comment, this returns **code + its docstring** in one bounded read. Measured on this repo:
  `keywords()` is **261 bytes** as a chunk vs **3,474** as a whole file — and the consumer that
  motivated this had been re-reading a 117 KB file nine times to find it.
  - The line numbers are a **handle you hand back, never a range you compute.**
  - **Gated on the file's content hash.** If the file changed since indexing, those lines now describe
    *different code* — slicing by them would return another symbol's body silently, with no error. A
    drifted file throws the new **`StalePointerError`** (exported) instead of guessing; recover with
    `index()` (~6 ms) + a fresh `recall()`. When the hash matches, the stored chunk and the live file
    are identical by construction, so the body is served verbatim with no re-parse (~0.6 ms).
  - Deliberately **not** keyed on symbol name: names are duplicated (`recall` exists on both `LiteCtx`
    and `ScopedView`), renamed by the very edits this guards against, and absent on ~40% of chunks —
    and a name-keyed lookup returns the *first* match, i.e. the wrong body, with no error.
  - A range matching no chunk → `null`, never a silent fallback to the whole file. Written memory is
    stored whole and has no chunks → `null`. `startLine`/`endLine` are required together.
  - `recall({ body: true })` is served through the **same gate**: a hit whose file drifted comes back
    with `body: null` rather than the pre-edit text (it nulls the one hit instead of throwing, so a
    single stale file can't blow up a result set). Previously it served the stale body silently.
  - Reachable from the MCP `get` tool (`startLine`/`endLine`, **0-based**, as `ChunkRef` carries them)
    and the CLI (`litectx get <id> --lines A-B`, **1-based** — it matches what `litectx recall` prints,
    so a range can be copied straight off the terminal). `ScopedView.get` carries it through.

### Fixed
- **An index no longer survives a litectx upgrade that would chunk it differently.** The chunker
  decides where a chunk *starts*, and `(mtime, size)` cannot see that a newer chunker would draw that
  boundary elsewhere — so an index built by an older litectx kept serving the old boundaries forever,
  silently, even after upgrading the package. Found in the wild: a consumer on 0.28.0 was reading chunk
  boundaries written a month earlier, and reported a docstring-attachment bug that had already been
  fixed — their index simply never re-chunked.
  - `index()` now stamps the index with a fingerprint of the litectx source that built it and
    **rebuilds automatically on a mismatch**. Cost: one full re-chunk on the first pass after an
    upgrade; every other pass is incremental as before.
  - The rebuild clears **file-sourced rows only** — written memory (`remember` / `ingest` / `stash`)
    survives it, exactly as it survives `force`.
  - The stamp is a **hash of litectx's own source**, not the package version (most releases don't touch
    indexing; stamping the version would force a needless re-chunk on every patch) and not a
    hand-maintained constant (which is forgettable — and forgetting it is precisely this bug). Stored
    in SQLite's built-in `PRAGMA user_version`: no new table, no migration. A pre-stamp index reads as
    `0`, which never matches, so **indexes already in the wild self-heal on their next pass**.

### CI / repo (repo-only — not shipped in the npm package)
- **Pinned the publish workflow's npm to `npm@11`** (was a floating `npm install -g npm@latest`).
  `npm@latest` rolled to `npm@12`, which dropped Node 20 (`EBADENGINE`) and broke the OIDC publish
  step. `npm@11` is still `>= 11.5.1` (what trusted publishing requires) and runs on Node 20, so the
  workflow stays on the Node version `better-sqlite3` has a prebuilt binary for. A floating CI
  dependency breaks on someone else's release schedule — pin it.
  *Known debt:* moving CI to Node 22+ will require a coupled `better-sqlite3` bump (no Node-22 ABI
  prebuilt at the pinned version). Node 20 is near EOL, so this is dated.
- **Untracked `.claude/`** (agent working state — memory, stashes, friction, local settings) via
  `.gitignore` + `git rm -r --cached`. Files stay on disk; they were never part of the package.
  `.github/` remains tracked — it is CI, not agent state.
- Committed the `package-lock.json` version bump to `0.28.0`, which was missed when `0.28.0` was cut
  (the lockfile still read `0.27.0` while `package.json` read `0.28.0`).

## [0.28.0] — 2026-07-09

### Added
- **`WRITE_KINDS` — the write-side kind vocabulary, exported** (adaptlearn upstream ask A2). The kinds
  `remember()` accepts (`fact | episode | doc` — `KINDS` minus `code`, which enters only via
  `index()`) are now a bindable constant, and `remember()`'s own validation checks against it (single
  source of truth — no re-typed list). Consumers that gate a config *before* calling `remember` (a
  schema validator) can import `WRITE_KINDS` instead of hardcoding the subset, so they can't drift if
  the write set ever widens or narrows. No behavior change; a drift-guard test asserts the accepted set
  equals the constant.

### Docs (repo-only — not shipped in the npm package)
- **PRD §3.1: recorded the litigated refusal of ML-grade PDF converters** (`MinerU`/`markitdown`) —
  rejected on two grounds (Python, so inexpressible as a JS-lib dep; and wasted on a recall index that
  keys off terms not layout); the robust-converter need is served by the existing convert-then-`ingest`
  seam.
- **Merged the two product PRDs into a single `docs/01-product/litectx-prd.md`** (Part 1 — the memory
  engine; Part 2 — the CE primitives). The former `litectx-memory-prd.md` + `litectx-ce-prd.md` were
  combined verbatim under one authority — every decision, validation, and exclusion record preserved,
  nothing cut. The seam is the part boundary; within a part a bare `§N` means that part, cross-part
  references read `Part 1 §N` / `Part 2 §N`.
- **Consistency pass on the merge:** collapsed the obsolete "two PRDs, do not fold" framing into one
  "one PRD, two parts" note; reconciled the requirement rollup + R-G5/R-S8 catalog rows with §8.1 (both
  now marked ⊘ DROPPED at every mention); fixed an inherited mislink (TL;DR `codegraph/contextgraph`
  `(§9)`→`(§2)`); de-ran-on the §15 status heading; removed a stray code fence folded in from `ce-tree.md`.
- **Cleaned `docs/01-product/benches-prd.md`** as the validation companion: added the
  `litectx-prd.md` cross-link, corrected "Five things"→"Seven findings (F1–F7)", and noted the F5
  reading-order.
- Retargeted all live references to the old PRD filenames (CLAUDE.md, `litectx.context.md`,
  `docs/00-context/README.md`, `baresuite-litectx-prd.md`, `build-studies.md`, `examples/contextgraph`,
  archived `barecontext-prd.md`). Frozen `.claude/stash/*` and prior dated CHANGELOG entries are left
  intact (renaming history would falsify it).

## [0.27.0] — 2026-07-05

### Added
- **`cosine` on recall hits — the semantic score, surfaced** (multis M13). In embeddings mode,
  `fact`/`episode` recall hits now carry `cosine`: the raw query↔hit semantic similarity in `[-1,1]`
  — the very KNN cosine litectx already computes to rank, returned verbatim so a consumer needn't
  re-embed the note and every candidate to get it. Distinct from `score` (blended BM25 + spreading,
  which reads `0.0` for a zero-shared-token paraphrase); `cosine` carries the meaning signal directly.
  **An unblessed signal, not a verdict** — it separates related from unrelated *in aggregate* but has
  **no reliable per-query threshold** (a real paraphrase and an unrelated note can share a band — the
  R-S8 finding), so the caller owns any cut. Absent in BM25-only mode and on `code`/`doc` hits (there
  cosine is a gated re-rank signal, not a surfaced score). Additive: `score` is unchanged; ranking is
  byte-identical (the cosine was already computed for the blend — now attached, not recomputed).
- **`scoped(tenant).forget({ id })` / `{ idPrefix }` — tenant-fenced delete-by-key** (multis M14).
  `{ id }`/`{ idPrefix }` now **combine** with a tenant scope to delete one row / one id's `#`-segments
  **for that owner only** — the delete-side mirror of the W4 `(scope, id)` upsert. The fence is
  **structural**: it matches the owner-qualified physical key (`owner\x1Fid`), so a *foreign* tenant's
  id matches nothing and returns **`0`** — the fence, not id-matching, decides (like a cross-tenant
  `get`). Retires the consumer's "scoped-`get` to verify, then owner-blind delete" bridge, which was
  safe only under a lib-external globally-unique-id invariant. `{ scope, by }` **still throws** (`by`
  is owner-blind provenance — the omission footgun). Base `ctx.forget({ id })` stays owner-blind
  (unchanged); `strictScope` fail-closed unchanged. Mem-axis only (never `docs`/blob). Defense-in-depth:
  the physical-key match **and** the redundant `mem_scope.owner` fence both hold — either alone suffices
  (mutation-verified: a leak needs both broken).

### Notes
- Both are additive and library-surface (reached via `ctx.scoped()`); the MCP/CLI `forget` verbs are
  single-tenant and owner-blind, so they are unchanged.

## [0.26.1] — 2026-06-29

### Docs (shipped in the npm package)
- **README: dropped the hardcoded version from the status line** (`Status: v0.16.1 — …` → `npm i litectx`).
  The version *badge* (auto from `package.json`) is now the single source of truth, so the headline can't
  drift behind the release the way the stale `v0.16.1` had (ten releases). No API change; the recent
  memory primitives (`forget({scope})`, `recentMemory`, `count`, supersede, `episodeWindowDays`,
  `enumerate`) were already documented under the Memory group.

## [0.26.0] — 2026-06-28

### Added
- **`enumerate({ kind, scope, offset, limit, body })`** — exhaustive, rank-free, scope-fenced paginated
  walk of one memory kind (`fact` | `episode`), for bareagent's RLM `scan` (count / "all of them"
  questions). The **structural opposite of `recall`**: no query, no score, no embedder — an ordered
  `rowid` table read that runs identically with the embeddings tier on or off. `recall` is FTS-gated,
  ranked, and capped, so it *misses the tail by design* (measured 0.05–0.24 recall on a "how many" ask);
  `enumerate` returns **exactly** the rows of a kind visible to the scope — unioning every page (`offset`
  0 until `nextOffset === null`) is gapless and dup-free. Returns `{ items, total, offset, nextOffset }`;
  `items` are pointer rows (`{ path, kind, format, occurredAt }`) plus verbatim `body` when `body:true`
  (same fidelity as `recall({body:true})`, `=== get(id).text`). `total` is the kind's scoped count.
  **Scope-fenced on `mem_scope.owner`** via the same resolver `recall`/`count` use (own ∪ shared only;
  `GLOBAL` → shared tier; `strictScope` → a missing scope throws), so it cannot leak another tenant's
  rows. Writes nothing to the recall audit log (a full scan is batch tooling, not user demand).
  **API-only, never model-callable** (like `stash`) — absent from the MCP/CLI surface. Bound on
  `ScopedView` so a tenant scope can't be forgotten. v1 is the **memory axis only**; a non-mem `kind`
  throws. (`code`/`doc` enumeration — a second expiry-aware `doc_scope` path — lands when a codebase-scan
  consumer exists. `OFFSET` is O(n) in SQLite; a `rowid`-cursor is the deferred large-store path.)

## [0.25.0] — 2026-06-28

### Added
- **Configurable episode retention window** (`episodeWindowDays`, retention model 2026-06-27) — the
  rolling window an `episode` stays retained and promote-eligible is now a `LiteCtxConfig` knob (default
  **30**, unchanged). One value drives **both** consumer sites — the write-time self-prune
  (`pruneStaleEpisodes`) and the `promotionCandidates` floor — so the two can never diverge. Shorten the
  window for data-minimization, lengthen it to retain older episodes longer; the formerly-hardcoded
  `ACTIVE_EPISODE_DAYS` demotes to the default for the field. **Facts are durable and untouched.**
  ⚠ The window is *coupled to the promotion ladder*: a window shorter than an episode's promote-and-prove
  time can prune it (and drop it below the promotion floor) before it reaches the threshold, so it never
  promotes — `30` is the safe default for exactly this reason. A non-positive / non-finite value is
  rejected at construction (it would silently destroy the scratchpad).

### Changed
- The two episode-window consumer sites (`pruneStaleEpisodes` on episode write; `promotionCandidates`'
  active-window floor) now read the resolved `this.episodeWindowDays` instead of the `ACTIVE_EPISODE_DAYS`
  const. With the option unset the resolved value is `30`, so the default path is byte-identical to 0.24.0
  (the unchanged `test/promotion.test.js` regression suite passes against the new code).

## [0.24.0] — 2026-06-27

### Added
- **Tenant-fenced supersede by stable key** (multis M4 W4) — re-`remember`ing the same `id` under the
  same `scope` now REPLACES the prior value in place (one row, the latest), so a restated fact never
  piles up; the SAME `id` under a DIFFERENT `scope` is a SEPARATE row, so one tenant can never overwrite
  another's memory by id. `remember` is the upsert; detecting "same subject, new value" stays the
  caller's job. (litectx delivers the upsert shape of the W4 ask — `remember`'s guaranteed, documented,
  tenant-fenced upsert — not a separate `update()` verb; the ask permits either.)

### Changed
- **Memory-axis rows are keyed by an owner-qualified physical key** (`owner\x1Fid`) so two tenants'
  same id are distinct rows under the one `path` primary key — no table-shape change (the five mem
  tables `mem`/`mem_text`/`mem_meta`/`mem_scope`/`file_embeddings` are untouched). The owner stays a
  `mem_scope` column too, because every list/search fence keys on that column, not the path. The public
  `id` is unchanged: `recall`/`get`/`recentMemory`/`promotionCandidates` strip the prefix on the way
  out, so an id round-trips back through `remember`/`get`. An ownerless (global / single-tenant) row
  keeps `path = id` verbatim — byte-identical to before.
- **A bare `get(id)` (no scope) can no longer reach a tenant-scoped row** on a multi-tenant instance —
  the owner-qualified key fences the by-id handle BY CONSTRUCTION (stronger than the prior "bare get is
  unfenced legacy" contract). A single-tenant instance (an `owner` set at construction) still resolves
  its own rows on a bare get; pass `{ scope }` to reach a specific tenant's row. Owner-blind precise
  `forget('id')` / `forget({ idPrefix })` matches on the public id, so it still reaches every tenant's
  copy of that id (the same cross-tenant reach the owner-blind `{ kind }` delete already had).

### Migration
- **One-time, automatic on open:** an existing owner-tagged `fact`/`episode` written by 0.21–0.23 (keyed
  on the bare id) is re-keyed to `owner\x1Fid` across all five mem tables + the `recall_log` demand
  history. Bounded (only `owner IS NOT NULL`; pre-W4 a collision was impossible, so each id had at most
  one owner → an unambiguous re-key). A no-op on a single-tenant / fresh db. Idempotent.

### Security
- A reserved separator (`\x1F`) in a caller-supplied `id` or `scope` is rejected on write — it can't be
  smuggled in to forge another tenant's physical key.

### Docs (`litectx.context.md` — shipped)
- Made three adopter contracts explicit (clarifying existing behavior, no API change): (1) a code hit's
  chunk body **includes the symbol's docstring** (JS/TS leading JSDoc/`//`; Python in-body), so
  `recall({ body: true })` returns the contract with the code for one-shot reading (blank-line-separated
  comments excepted); (2) `remember`'s `expiresAt` is **doc-axis only** — ignored for `fact`/`episode`
  (no per-row TTL; episodes 30-day prune, facts durable); (3) **episodes are session-fenced**, so a
  `recentMemory({ kind:'episode' })` conversation window only survives a restart if the instance is built
  without an explicit `session` (or reuses a stable one) — facts are cross-session.

## [0.23.0] — 2026-06-27

### Added
- **`recentMemory` on the memory axis** (multis M4 R3) — time-ordered recency over `fact`/`episode`,
  the last piece that lets a consumer keep **no** homegrown memory store. The verb was doc-axis only
  (newest uploads for the empty-FTS-match fallback); now a `kind` selects the axis:
  - `kind: 'fact' | 'episode'` (or an array) → that tenant's memory, **newest-first by `occurredAt`
    (episodes) / `createdAt` (facts)**, fenced on `mem_scope.owner` (`tenant ∪ shared`, session-aware) —
    the **same** fence as `recall`/`get`, so it can never surface another tenant's rows.
  - `kind` omitted or `'doc'` → unchanged doc-axis behavior (byte-identical).
  - Returns `recall`-shaped hits + `createdAt` + `occurredAt` (memory rows) + the opaque `meta` —
    **where the caller carries `role`/turn markers; litectx never parses the stored text** (so the
    conversation window reconstructs faithfully without lossy string-parsing). `body:true` inlines the
    verbatim text. Logs no recall (recency is not query-demand). Mixing `doc` with `fact`/`episode` in
    one call **throws** (distinct scope axes). Under `strictScope`, a missing `scope` throws on either.
  - Backed by a new `mem_scope.created_at` column, written unconditionally (column-additive ALTER; a
    legacy row with no `created_at` sorts last, undated). `ScopedView.recentMemory` carries the bound
    scope and gains `kind`.
- **`count({ scope, kind })`** (multis M4 O1) — per-tenant memory count by kind for `/memory`-style
  surfaces, without pulling rows. Tenant-fenced + expiry-aware on the **same** predicates as
  `recall`/`recentMemory` (`fact`/`episode` on `mem_scope.owner`, direct `doc` on `doc_scope.scope` with
  expired excluded). Additive, so `kind` may span both axes in one call (each counted under its own
  fence, summed); `kind` omitted → all three writable kinds for the scope. Fail-closed under
  `strictScope`. On `ScopedView` too.

### Changed
- **The per-tenant memory fence now also covers the KNN/semantic recall path** is **confirmed and
  regression-locked** (multis M4 R4) — `recall(kind:'fact'|'episode', scope)` with embeddings on blends
  BM25 + cosine while a semantic nominee stays inside `mem_scope.owner`: a fact only another tenant holds
  is never floated past the gate. (No code change — `knnCandidates` already routed through the fence;
  this release adds the proof: a fence-bypass mutation makes a cross-tenant nominee leak, and the test
  fails.)

### Docs (shipped — bundled into this bump)
- **`litectx.context.md`: PDF complex-layout guidance.** Documented that the `pdfjs` text-layer
  extraction is deliberately not ML-grade (the output feeds a term-keyed recall index, so layout/table/
  OCR fidelity buys nothing), and pointed adopters with complex-layout PDFs at the existing seam — run
  your own converter (e.g. MinerU/markitdown) and `ingest()` the resulting markdown.

## [0.22.0] — 2026-06-27

### Added
- **Tenant-scoped memory `forget` from one shared instance** (multis M4). The delete-side mirror of the
  0.21.0 read fence — until now `forget` could drop one row by id or bulk-invalidate by `{ kind, by }`
  **owner-blind** (across every tenant), so a shared instance had no way to clear one tenant's memory
  without reaching another's. Now:
  - `forget({ scope, kind? })` deletes **only** that owner's `fact` + `episode` rows (optionally one
    `kind`) — a tenant string → `mem_scope.owner = scope`, `GLOBAL` → the shared tier (`owner IS NULL`)
    **only**. A tenant forget uses the stricter `owner = scope` (never the read fence's `owner ∪ global`),
    so it can never wipe the shared/global memory for everyone.
  - `ctx.scoped(tenant).forget()` / `.forget({ kind })` — the bound-view form (no scope to omit); the
    `ScopedView` now exposes `forget`.
  - **Mem-axis only:** never touches a tenant's `doc`/blob uploads (separate `doc_scope` axis), another
    tenant's rows, or the stash (`evict`'s domain).
  - Under `strictScope`, a **scope-less** memory forget (`forget({})` or owner-blind `forget({ kind })`)
    **throws** — a tenant-blind wipe is unexpressible by omission. Legacy `forget('id')` and
    `forget({ kind, by })` are unchanged on a non-strict instance.
- **Precise by-key selectors on `forget()`'s object form** — `forget({ id })` (one row, == the string
  form) and `forget({ idPrefix })` (a base id **and** all its `<base>#<n>` segments — the clean-re-ingest
  handle for a multi-segment `ingest` doc, `#`-anchored so `kb:guide` spares `kb:guidebook`). Explicit
  by-key targets, so they run even under `strictScope` (only omission-based blind wipes fail closed).
  A tenant `forget({ scope })` combines **only** with `{ kind }` — passing `{ id }` / `{ idPrefix }` /
  `{ by }` alongside **throws** rather than silently dropping the narrower and widening into a full tenant
  wipe (also closes the scoped-view footgun where an injected scope would turn `scoped(A).forget({ by })`
  into a full tenant-A wipe).

## [0.21.0] — 2026-06-25

### Added
- **Per-tenant isolation on the MEMORY axis from one shared instance** (multis M4). Until now `fact`/
  `episode` isolation came **only** from the `owner`/`session` bound at construction, so a single
  `LiteCtx` could not fence per-tenant memory — the per-call `scope` drove the doc axis alone. Now a
  per-call `scope` (a tenant string, or `GLOBAL`) maps to the `fact`/`episode` `mem_scope.owner`, so one
  instance fences memory per tenant the same way it already fences uploads:
  - `recall(q, { kind: 'fact'|'episode', scope })` returns that tenant's memory **∪ the global tier**,
    never another tenant's — on **both** the BM25 and the embeddings/KNN paths (cosine can't float
    another tenant's memory past the gate).
  - `remember(id, text, { kind: 'fact'|'episode', scope })` writes that tenant's owner (`GLOBAL` → the
    shared tier).
  - `get(id, { scope })` is fenced too — a scoped/`GLOBAL` fetch of a `fact`/`episode` owned by a
    different tenant returns `null` (closing the by-id leak; fencing recall without `get` is only half
    the boundary). Bare non-strict `get(id)` stays unfenced (legacy); a bare strict `get(id)` throws.
  - `reviewCandidates(threshold, { scope })` and `promotionCandidates(threshold, { scope })` fence the
    promotion ladder to the same tenant.
  - **`ctx.scoped(tenant)`** now binds **every fenceable kind** — its `recall`/`remember`/`recentMemory`
    plus new bound `reviewCandidates`/`promotionCandidates` all carry the tenant automatically, so a
    single instance is a complete multi-tenant store with no per-call scope to forget.

### Changed
- **`strictScope` now fails closed on the memory axis too** (was doc/blob-only in 0.18.0). Under
  `strictScope: true`, a missing `scope` on a `fact`/`episode` `recall`/`remember` or on
  `reviewCandidates`/`promotionCandidates` **throws** (pass a tenant `scope` or `GLOBAL`); only `code`
  (repo-global) is exempt. This revises the 0.18.0 "memory axis untouched" carve-out — the M4 ask
  explicitly extends the fail-closed discipline across all kinds. **`strictScope` defaults off**, so a
  non-strict single-tenant store (instance `owner`/`session`, or none) is **byte-identical** — the new
  fence falls back to the instance owner whenever no per-call scope is passed.

## [0.20.0] — 2026-06-25

### Added
- **`ctx.recentMemory(opts?)` — a scope-fenced recency view over written `doc` memory** (multis M3
  fast-follow). It is the recency sibling of `recall({ kind: "doc" })`, for the **empty-FTS-match
  fallback**: an all-stopword query (*"what did I say"*) makes `recall` return `[]` (no relevance to
  rank on), so a consumer that wants to still ground the agent calls `recentMemory({ scope })` to get
  the latest uploads for that scope instead.
  - **A separate verb, not a `recall` flag.** The consumer owns the *policy* (whether/when to fall
    back); litectx owns the *mechanism*. Folding recency into `recall` would mix a recency ordering
    into a relevance ranking and let it pollute the demand signal — so it parallels the existing
    `recentActivity()` (recency views are isolated from recall ranking).
  - **Scope-fenced + expiry-aware exactly like `recall`'s doc path** (same `doc_scope` predicate):
    `scope` narrows to `scope ∪ null-global`, `GLOBAL` = the shared tier only, and expired rows are
    always excluded — the fallback can never leak another tenant's upload or surface a dead row. Under
    `strictScope`, a missing `scope` throws (the doc axis, like `recall({kind:'doc'})`/`get`/`ingest`).
  - Returns direct `doc` rows (those written via `ingest`/`remember`; blobs included by filename),
    newest first, capped at `n` (default 10), each a `recall`-shaped hit plus `createdAt` (epoch ms),
    with `body: true` inlining the verbatim text (`null` for a blob). `fact`/`episode` (owner/session
    axis) and `code`/files are out of scope by construction. Also on `ScopedView`. Writes no recall log.
  - Storage: `doc_scope` gains a `created_at` column (column-additive `ALTER` on existing DBs; a direct
    doc written before this field sorts last as undated). The write path now records a `doc_scope` row
    for **every** direct doc — a `scope=NULL, expires_at=NULL` row is byte-identical to the old "no row"
    under the recall/get LEFT JOIN, so the scope fence is unchanged.

## [0.19.0] — 2026-06-23

### Added
- **Plaintext family (`.txt` / `.text` / `.log` / `.csv`) is now chunked + body-searchable on `ingest`**
  (multis M3 plaintext-chunker ask). Previously these fell through to the byte-exact **blob** path —
  ingested without error but **0 chunks, body unsearchable** (a silent no-op for a type multis advertises).
  They now route through a new `"text"` mode:
  - **Already plaintext → no parser, no optional peer dep, no new format-native chunker.** They reuse the
    **same headless packer** the PDF/headless-md path already uses (POC-validated): **blank-line paragraphs
    where present, else individual lines** (line-oriented logs/CSV), packed under the ~800-char budget. A
    paragraph or line is **never split or truncated** — a lone over-budget line rides whole (one segment).
  - **No heading semantics**: a leading `#` in a `.log`/`.txt` is literal text, never a markdown section
    (so a hash-prefixed log line is preserved, not mangled by the md heading-splitter).
  - **CSV** is chunked as **raw text** (rows become searchable); a structured/columnar parse is out of scope.
  - Rows are `kind:"doc"`, `source='direct'` (survive every `index()` pass), carry `format`
    (`"txt"|"log"|"csv"`; `"text"`→`"txt"`), and honor `scope`/`expiresAt` like every other ingest.
    Detection is **by extension** (or the `format` override) — extension-only, no MIME sniffing.
  - `ingest()`'s return already distinguishes the two outcomes (`{ mode: "chunked" | "blob", chunks }`),
    so a host can tell "indexed + searchable" from "stored, not searchable" without inferring from a `0`.
  - The chunkable allowlist stays **closed**: every other type (`xlsx`/`xml`/`code`/binary, and text
    formats not on the list such as `.tsv`) is still a byte-exact blob.

## [0.18.0] — 2026-06-18

### Added
- **Fail-closed multi-tenant scope for the doc axis (`strictScope`, `GLOBAL`, `ctx.scoped()`).** On a
  shared store holding per-upload-scoped docs/blobs, a *missing* `scope` previously meant "see/write
  everything" — correct for the single-tenant origin, a silent cross-tenant leak the moment the store
  carries scopes. Three additive, backward-compatible pieces close it (multis M3 ask):
  - **`new LiteCtx({ strictScope: true })`** — a missing scope on `recall({kind:'doc'})`, `get`,
    `ingest`, or `remember({kind:'doc'})` now **throws** instead of returning/writing every tenant's
    rows (read *and* write — an un-scoped `ingest` silently publishing to the shared tier is a
    *persistent* leak, so the write path fails closed too). Default **off** → existing single-tenant
    callers are byte-identical. Governs the **doc/blob axis only**: `fact`/`episode` (the
    `owner`/`session` memory axis) and `code` are untouched.
  - **`GLOBAL`** (exported sentinel) — the unambiguous opt-in for the shared tier on read *or* write, so
    "deliberately global" is never spelled the same as "I forgot." A read/write **sentinel, never a
    stored value** (maps to `doc_scope.scope IS NULL`) → no migration, the `scope ∪ NULL` union intact.
  - **`ctx.scoped(scope)`** → a `ScopedView` whose `recall`/`get`/`ingest`/`remember` carry the bound
    scope automatically — no per-call `scope` to forget (the doc-axis analogue of binding `owner`/
    `session` once on the instance). Binding with no scope throws at creation. Pairs with `strictScope`:
    the flag makes the base methods safe, the view makes the safe path the only path a call site touches.
- A *set* tenant scope is unchanged: `recall`/`get` still return `scope ∪ NULL-global` and never another
  tenant. No schema change (the `doc_scope` sidecar already existed for R2).

## [0.17.1] — 2026-06-18

### Fixed
- **Widen the `pdfjs-dist` peer range to `^4.0.0 || ^5.0.0 || ^6.0.0`** (was `^4.0.0`). The range was
  pinned to the major the shipped tests run against (4.10.38), needlessly excluding the current 5.x/6.x
  lines — a host on pdfjs-dist 5.x (e.g. a `peerOptional` conflict on install) was a **cosmetic** range
  miss, not an API incompatibility. Verified: litectx's exact extraction path (`legacy/build/pdf.mjs` →
  `getDocument/numPages/getPage/getTextContent/item.{str,transform,hasEOL}/destroy`) produces
  **byte-identical** output (same sha256) on 4.x, 5.x, and 6.x against a real PDF. No code change.

## [0.17.0] — 2026-06-18

### Added
- **`ctx.ingest(buffer, opts?)` — unified file ingest** (the chat-upload flow — bytes + filename, no on-disk
  file; the third ingest path beside `index()` and `remember()`). Routed by extension:
  - **md / pdf / docx → chunkable**: converted to markdown, segmented, stored as `source='direct'` doc rows
    that rank alongside file `md` docs, carry `format` under `kind:"doc"`, and survive every `index()` pass.
    **md** segments directly; **DOCX** (`mammoth`) keeps heading structure → one section per segment; **PDF**
    (`pdfjs-dist`) is flat text, so paragraphs are **reconstructed from inter-line vertical gaps** and packed
    — **whole paragraphs only, never splitting a paragraph or word** — under ~800 chars (a lone over-cap
    paragraph rides whole rather than be truncated). Scanned/image-only PDFs are not OCR'd (clear "no
    extractable text").
  - **everything else (csv / xlsx / xml / code / binary) → byte-exact blob**: stored verbatim in a SQLite
    `BLOB` (round-trips byte-identical, incl. non-UTF8), **filename indexed** for recall but body **never
    parsed/chunked**; `get(id)` returns the **original bytes** (`item.bytes`, `item.text === null`). litectx
    becomes the single durable store — no parallel file store needed.

  Re-ingesting the same `id` is an upsert (orphaned segments **and** any prior blob dropped, even across a
  chunked↔blob switch). (Supersedes the unreleased `ingestDocument` — never published, so no migration.)
- **Per-upload `scope` fences both `recall` AND `get`** (multis M3 R2). Tag each `ingest`/`remember` doc/blob
  with a `scope` (e.g. a chat id). A scoped `recall({ scope })` returns **`scope ∪ null-global`** and nothing
  from another scope; `get(id, { scope })` applies the **same fence to the direct handle** — a doc/blob
  tagged with another scope returns `null` (global/null-scope rows stay visible to all). Fencing the handle
  too is load-bearing: ids are guessable, so isolation can't rest on search alone. `get(id)` **without**
  `scope` is unchanged (unfenced by id — the `owner`/`session` fetch model is untouched; the customer-tenant
  path opts into the stricter check because it has the stricter threat model). Unset = global
  (backward-compatible). A distinct axis from the instance `owner`/`session` (which scope `fact`/`episode`).
- **Per-record expiry `expiresAt` + `ctx.purge(opts?)`** (multis M3 R5). An upload may carry `expiresAt`
  (epoch ms; unset = keep forever); once past, it is **excluded from `recall`/`get`** and reclaimed (bytes and
  all) by `purge()`. The consumer owns the retention *schedule*; litectx owns the honor + reclaim.
- **Untrusted-input bounds** on ingest (§4): `maxSize` (10 MB, also caps a blob), `maxPages` (2000), and a
  **per-page** `parseTimeoutMs` (30 s) — oversized / over-page / corrupt / encrypted / no-text inputs throw a
  specific error and write nothing. (A whole-parse `setTimeout` race was dropped after a POC proved it can't
  interrupt pdfjs's microtask-bound CPU work; `maxSize`/`maxPages` bound the single-page case.)
- **`pdfjs-dist` + `mammoth` as optional peer deps** (`peerDependenciesMeta.optional`, mirroring
  `@huggingface/transformers`) — lazy-loaded on the first chunkable (pdf/docx) ingest, so `npm i litectx`
  stays lean/offline; a blob or md ingest needs neither, and a consumer who never ingests pays nothing.

### Security
- Document ingest hardens the untrusted-input boundary: PDF JS execution + `eval` disabled
  (`isEvalSupported: false`, scripting/XFA off — mitigating the pdf.js font-path RCE class, CVE-2024-4367),
  `useSystemFonts: false` (no local font enumeration — text extraction never renders glyphs), and DOCX XML
  parsed without external-entity resolution (no XXE file-read/SSRF; verified against `@xmldom`). `litectx.context.md`
  documents the two residual, deployment-shaped limits for fully-untrusted uploads (decompressed-size isn't
  bounded by `maxSize`; a CPU-bound parse can't be preempted — run hostile input in a worker thread).
- The **blob path is never parsed** (bytes stored verbatim), so it carries none of the parser-RCE/XXE surface
  — its only bound is `maxSize`. All new storage (scope/expiry sidecar, blob bytes, `purge`) uses bound
  parameters; the byte-exact `BLOB` round-trip + cross-scope fencing + expiry exclusion are POC-proven with
  negative controls (a `TEXT` column mangles non-UTF8; an unscoped recall sees all).
- **Tenant isolation hardened (security review).** The scope fence was extended from `recall` to `get` — a
  by-id fetch with a mismatched `scope` now returns `null`, closing a cross-scope read of a *guessed* id
  (derived ids slug the filename). Consumer obligations documented in `litectx.context.md`: pass `scope` to
  **both** `recall` and `get` on customer-reachable paths, never expose a bare `get(id)`, and namespace ids
  per scope (defense-in-depth). Blob bytes are returned **verbatim** — the host must treat them as untrusted
  on egress (`Content-Disposition: attachment`; no inline render).

## [0.16.2] — 2026-06-17

### Documentation
- **README rewritten value-first** around the **two cores** (active-decay memory + the write/select/compress/isolate toolkit) and **two ways to use it** (code-aware memory layer over MCP · context-engineering library in your loop). Mechanism moved to a single "Under the hood" section; PRD / benches-PRD / internal-doc links dropped. No package code changed.

## [0.16.1] — 2026-06-14

### Changed
- **`WriteAudit` is decoupled from `writeGate`.** A `writeAudit` sink now records a JSONL decision line
  for **every** `remember()` whenever it is set — previously the emit lived inside the `writeGate` branch,
  so a write audit required also wiring a gate. Without a gate, each write is logged as a synthetic
  `allow` (`reason: "no-gate"`); with a gate, behavior is unchanged (the gate's decision is logged and
  `deny` still blocks). This makes `WriteAudit` usable as the standalone paper-trail its docstring
  describes — wire a sink, get an audit trail, no permissive gate needed. Strictly additive (audit-
  without-gate previously did nothing). `test/writegate.test.js` (+3).

## [0.16.0] — 2026-06-14

### Added
- **`trim(units, policy)` — the transcript-truncation verb (R-C5).** Evicts old turns by recency and
  returns the **harvest-before-evict worklist**: where `assemble` produces a non-destructive per-step
  view, `trim`'s intent is eviction, so it hands back `harvest` (the dropped units with content intact)
  to persist *before* you discard them from the canonical transcript. A **thin verb** — SIZE
  (`maxTokens`) delegates wholesale to `assemble`'s fit (POC: `===` unit-for-unit); COUNT (`keepLastN`)
  is the net-new turn-granular policy no token budget can express when turn sizes vary. Both preserve
  the `pinned`/`atomic` invariants. This is the litectx half of the RT-2 harvest-before-evict interlock
  (CE-PRD §8.2). API-only (§10.5). New export: `trim`. POC `poc/rc5-trim-poc.mjs`; `test/trim.test.js` (15).

## [0.15.0] — 2026-06-14

### Added
- **contextgraph — the CE-pipeline observability primitive.** `observe(ctx)` wraps a `LiteCtx` so every
  CE verb call is recorded LIVE into `ctx.trace` — a pipeline graph whose nodes are the verbs a design
  composes and whose edges are the data handed between them. Two ways in: `observe(new LiteCtx(...))` or
  the `trace: true` config; `ctx.tap(verb, fn)` folds in the free-function verbs (`assemble`/`compress`/
  `summaryWindow`). It works with **zero** litectx-internal changes — every verb already returns an
  accountable result, so the proxy reads args-in/result-out. New exports: `observe`, `ContextGraph` (the
  recorder — `.json()` + an agent-readable `.mermaid()`), and the verb→primitive taxonomy (`PRIMITIVES`,
  `VERBS_BY_PRIMITIVE`, `PRIMITIVE`) grounded in the CE-PRD skill-map. This is the **pipeline** view —
  sibling to `codegraph`'s content view (`getNode`/`related`/`impact`); both are views over the same data,
  not re-extractions. litectx ships the trace data + Mermaid; SVG (flow + Write/Select/Compress/Isolate
  coverage tree) and an interactive viewer live in `examples/contextgraph`. Setup for both graphs:
  `docs/03-usage/graphs.md`. A bare instance (no `trace`) is untouched — no proxy, zero overhead.

### Changed
- **README — cross-session-memory claim sharpened to shortlist-grade.** The F5 test (below) found
  semantic recall surfaces the right past decision into the top-few results but not reliably at #1, so
  the Validation note now reads "a shortlist, not a guaranteed #1 hit." Added two rows to the Validation
  table for the new CE-verb gates. Docs only.
- **README — added a shared "The bare ecosystem" section** (Core / Optional-reach list covering all six
  modules: `bareagent` · `bareguard` · `litectx`, plus `barebrowse` · `baremobile` · `beeperbox`). litectx
  is positioned as the tree-sitter memory-with-decay + lightweight context-engineering (write/select/compress/isolate)
  member. The same section now ships across all six repos. Docs only.

### Internal (validation — `poc/` + CI; not part of the shipped package)
- **The bench arc is closed.** Ran the **F5 cross-session-memory** test (`poc/cross-session-memory-poc.mjs`):
  on real, uncrafted decisions with adversarial decoys, semantic recall is a **qualified win** — top-5 70%
  vs 20% lexical (OFF at chance), but P@1 0% (near-neighbour decisions win the top slot). Surfaces, not
  bullseyes — the same through-line as the in-run findings.
- **Two durable VALUE gates added and wired into CI:** `bench:assemble` (the COMPRESS tier rescues a
  needed unit FIT would drop) and `bench:summary` (the rolling summary retains dropped-turn decisions, via
  a stub summarizer). Both are pure/deterministic/offline/free, so they run on **every push/PR** — a
  regression in either CE verb's reason-to-exist now blocks merge. Mutation-verified (RED on a real src
  regression, GREEN clean). Added a `bench:all` aggregator for the pre-release ritual.
- **Validation framing settled.** The redundant `realwork-bench` stays **unbuilt** (it only re-scored
  existing benches); the optional Part-B "factory spike" is **parked** (off-roadmap). See
  `docs/01-product/benches-prd.md`.

## [0.14.1] — 2026-06-14

### Changed
- **README rewritten around the context-engineering framing.** Adopts the bareagent README skeleton
  (banner → quick start → *What's inside* → *Surfaces* → *Recipes* → *Validation* → ecosystem), groups
  the ~20 public verbs into five buckets, and adds a grounded **Validation** table (the bench gates) with
  an honest *"what we don't claim"* scope note (in-run navigation is a nudge, not a rescue; the measured
  edge is durable cross-session memory + impact's safety invariant). Removed the per-release status dump
  from the intro — that history lives in this file. Logo simplified to a CE-forward wordmark
  (`write · select · compress · isolate`). Docs only — no code or API change.

### Fixed
- **A denied write is now a true no-op.** `remember()` checked the `writeGate` *after* computing the
  embedding and pruning stale episodes, so a `deny` still spent an embed and mutated the store. The gate
  now runs **before any side effect** — on `deny` nothing is embedded, pruned, or written. The allow-path
  order (embed → prune → write) is unchanged. Regression test verified to fail on the pre-fix code.

### Security
- **The embeddings ML stack is no longer installed by default.** `@huggingface/transformers` moved from
  `optionalDependencies` (which npm installs by default) to an **optional `peerDependency`** (marked
  `optional` in `peerDependenciesMeta`), so `npm i litectx` stays lean + offline-capable. Adopters opt in
  with `npm i @huggingface/transformers` — the embedder already errors with that exact instruction when
  it's absent. Shrinks the default supply-chain surface; no API change.
- **`git ls-files` argument hardening.** `collectFiles()` now passes `--` before pathspecs (parity with
  the `git log` and `rg` calls), so a pathspec can never be misread as a git option.

## [0.14.0] — 2026-06-14

### Added
- **`summaryWindow(units, ctx)` — the R-C6 rolling-summary read-path verb.** Under budget pressure it keeps
  the last-N transcript turns **verbatim** and rolls everything **older** into one rolling summary, then
  budget-fits the result via `assemble`. litectx owns the policy (trigger — engaged only when the transcript
  exceeds budget; N — `ctx.summaryKeep`, default 8; the splice); the **host owns the model** (`ctx.summarize`,
  a provider-bound `(messages) => Promise<string>` — litectx never calls a model itself). The summary is a
  synthetic unit placed as the freshest content (a cache-stable dynamic suffix; the verbatim prefix stays
  byte-identical for prefix caching) and is **restorable** — folded turns are reported in `dropped` with
  reason `"summarized"` and listed on the summary unit's `summarizes`, recoverable by id. Never overflows
  (the summary fits via `assemble`, or is dropped like any unit) and **never worse than FIT** (falls back to
  a plain `assemble` when unwired, when everything already fits, or when there are < 2 older turns to fold).
  POC-gated (`poc/rc6-summarywindow-poc.mjs`): at equal budget, summaryWindow retained the dropped-turn
  answers FIT-drop lost (discriminator 3/3 vs 0/3 on a live model). Integration with bareagent's real
  `summarize()` seam is pending its §23 build; this verb stands alone with any host-supplied summarizer.

## [0.13.0] — 2026-06-14

### Added
- **Write-gate emitter (CE-PRD §10.1).** `remember()` gains an opt-in `writeGate` hook: when a
  `LiteCtxConfig.writeGate` (any object with a `.check(action)`) is wired, a write is first emitted as a
  gate-able action `{ type: "memory.write", kind, provenance, text, id, meta?, injectionRisk? }` and
  checked **before it commits** — a `deny` outcome throws `WriteDeniedError` and the write does **not**
  persist; `allow`/`ask` proceed. litectx states the **source** (`provenance`) plus an optional
  guardrails-set `injectionRisk` shape flag, and never makes the content judgment (the §6 line —
  bareguard, or any gate, renders deny/ask). New exports: `toWriteAction` (the pure emitter),
  `WriteAudit` (a standalone JSONL audit sink that ships **no** secret patterns — a host-supplied
  `redact` scrubs), and `WriteDeniedError`. Default unset = no gate, **byte-identical** to prior writes.
  Grounded end-to-end on the **real bareguard `Gate`** (`poc/write-gate-emitter-poc.mjs`, 13/13): the
  emitted shape is load-bearing (strip `provenance`/`injectionRisk` → the decision flips back to allow)
  and floor supremacy holds (`injectionRisk:"high"` denies **through** an allowlist). Demand-gated — no
  consumer emits gate actions yet; `memory.inject` is reserved in the type but has no producer.
- **`assemble()` COMPRESS budget tier (Build B).** When the budget-fit would drop a parseable code/doc
  unit, it is now recovered as its `compress()` **signature** (header + doc, body elided) before being
  evicted — marked `compressed: true` on the kept unit, full body still recoverable by id like a drop.
  The tier is **rank/recency-driven** (reuses FIT's existing order; *not* a positional middle rule —
  lost-in-the-middle was refuted at realistic scale) and fires only when the signature both **saves**
  bytes and **fits** the remaining budget. Grounded in two POCs: `poc/compress-middle-poc.mjs` (the
  rendering decision — signature 6/6 vs drop 0/6 for structural content, 0 hallucination) and
  **`poc/assemble-compress-seam-poc.mjs` — the integration, on REAL functions through the SHIPPED verb
  with a live model**: seam mechanic 8/8, **PARAMS retrieval signature 8/8 vs drop 0/8** (the signature
  preserves the API that eviction loses, even for doc-less bare-header functions), mean real byte saving
  **81%** (51–97%).
- SELECT (recall-inject) is **deliberately not** part of `assemble()` — auto-SELECT on in-window signal
  was POC-killed (`assemble-select-poc.mjs`); the path-fetch case is served by `get`/`impact` and the
  never-read mode needs its own POC. `ctx.task` stays reserved.

### Changed
- **`assemble()` is now `async`** (returns `Promise<AssembleResult>`). The only await is `compress()`,
  a pure tree-sitter render — the verb stays deterministic and cache-stable. **Signature change, but
  compatible with the one live consumer:** bareagent's adapter already `await`s the assembler
  (`bareagent/src/context-units.js:217`, typed `(units, ctx) => any | Promise<any>`), so awaiting a now-
  async return is transparent. Consumers pinning `litectx ^0.11.0` (bareagent does) need a minor-version
  bump to receive COMPRESS — additive, no code change. The FIT path is byte-identical post-change
  (verified 19% @25% / 3.8% @50% on 1059 real deps, `poc/assemble-verify-shipped.mjs`).
- **Docs consolidation (repo-only — no package, API, or behavior change).** The `docs/` set was merged
  into fewer canonical homes, with every inbound reference repointed and **zero dangling links** (incl.
  the cross-repo bareagent PRD citation):
  - `02-engineering/` (5 → 2): `bare-suite-buildable-now.md` + `litectx-for-baresuite.md` →
    **`baresuite-litectx-prd.md`** (the litectx↔baresuite integration contract; §4.1/§4.4 anchors kept
    for cross-repo citations); `aurora-borrow-ledger.md` + `copy-pattern-studies.md` +
    `ce-eval-harness-scenario.md` → **`build-studies.md`** (Parts A–C, internal section numbers kept).
  - `00-context/`: `ce-flow.md` + `ctx-ifra.md` → `build-studies.md` (Parts D–E); `ce-tree.md` →
    **`litectx-ce-prd.md` Appendix CE-T** (headers namespaced `CE-T.*` so `§N` citations still resolve).
    `00-context/README.md` rewritten as the CE doc-set index/map.
  - `barecontext-prd.md` (superseded SEED) → `docs/archive/`.

## [0.12.0] — 2026-06-13

The Isolate scope model — written memory scopes to its actor (`owner`) and run (`session`), so a
long-running / multi-agent host can keep contexts from bleeding.

### Added
- **`owner` / `session` scope keys — the Isolate scope model (§4.4; gate #1 cleared on real data).**
  Two optional `LiteCtxConfig` keys that scope written memory so a long-running / multi-agent host can
  keep contexts from bleeding. `owner` = the actor that owns durable `fact`s; `session` = the run that
  owns volatile `episode`s. **Kind-aware at write:** a `fact` is owner-scoped (durable, cross-session),
  an `episode` is owner + session (volatile, own-run); `code`/`doc` are never scoped (they are the
  per-worktree file index, not shared memory). **`recall` filters both ranking paths** (BM25 *and* the
  embeddings/KNN nominator): `(:me IS NULL OR owner IS NULL OR owner = :me) AND (:sid IS NULL OR session
  IS NULL OR session = :sid)` — an **unset** reader sees everything (single-tenant default, byte-
  identical to pre-scope behavior), a **set** reader sees its own + global (`NULL`) memory only. Stored
  in a new non-FTS sibling table `mem_scope` (mirrors `mem_meta`: a `CREATE TABLE IF NOT EXISTS`, no
  backfill — old DBs read as fully unscoped/visible; the `mem` FTS5 table takes no new columns).
  `forget` and the episode-prune drop the scope row, so a reused id never inherits a ghost scope.
  **Load-bearing, not bloat:** gate #1 (`poc/scope-session-poc.mjs`, 12 real Claude Code session
  transcripts) showed a run's own episodes get **buried by more-relevant older sessions** — rank-1
  stolen 5/6 (BM25) / 9/10 (embeddings) — because recency is not a ranking term; only an explicit
  `session` filter recovers them (`poc/RESULTS.md` §4.5 gate #1). Identity is the host's to resolve and
  thread (git email / OS user / run id); litectx stores + filters, never sniffs. (Tests
  `test/scope.test.js`, 6.)

## [0.11.0] — 2026-06-13

The assemble read-path keystone — litectx now budget-fits a neutral transcript for the next model call.

### Added
- **`assemble(units, ctx) → { units, dropped, tokens }` — the RT-1 budget-fit verb (CE read-path
  keystone).** A pure free function: a host loop hands litectx a neutral **unit** array (its messages,
  grammar-stripped — `{ id, role, content, kind?, pinned?, atomic?, tokensApprox? }`) plus a token
  `budget`, and gets back the fitted **view** for the next model call. litectx owns content + relevance,
  never the provider's grammar — two flags carry the contract: **`pinned`** units never drop or reorder
  (system prompt, current task; budget is the un-pinned room), and **`atomic`** units (a tool-call + its
  result) are kept-or-dropped **whole**, so broken grammar is unrepresentable, not caught. The fit is
  **recency-anchored** — the one constraint the budget-fit POC pinned (re-reads are recency-bound, not
  topic-bound; semantic re-rank of the transcript does not help) — so it keeps the newest un-pinned units
  and never reorders (**cache-stable**, deterministic). `dropped[]` accounts for every elided unit (no
  silent loss; restorable by `id` from the host's canonical transcript). Best-effort, never a hard cap.
  **v1 ships FIT only**; SELECT (recall-inject) + COMPRESS (signature-tier) are the next slice (COMPRESS
  needs a `format` only recall-injected units carry). POC evidence: `poc/assemble-fit-poc.mjs` (structural)
  + `poc/assemble-verify-shipped.mjs` (the **shipped** verb: 3.8% silent-loss @50% over 1059 real deps —
  budget-honest; the POC's inline 1.8% was an atomic-overflow artifact, corrected) + `poc/assemble-fit-model-poc.mjs`
  (live model, 8/8 present vs 0/8 absent), `poc/RESULTS.md`. (Tests `test/assemble.test.js`, 12.)

## [0.10.0] — 2026-06-12

The memory socket — litectx now drops in as a host's swappable memory backend (RT-3), with content and
opaque metadata that travel with a hit.

### Added
- **`recall(query, { body: true })` — inline-body flag.** Off by default (recall returns ranked
  *pointers*, not payloads); opt in to get each hit's content as `hit.body` and skip the follow-up
  `get()`s. litectx owns the routing because *where the body lives is kind-dependent*: written memory
  comes back **verbatim**; a file hit returns its **localized chunk** (the indexed text that ranked —
  drift-free, served from the index, survives the file leaving disk) via the new internal
  `store.chunkBodyAt`; when nothing localized, the whole file is read fresh from disk; `null` when the
  file is gone or the id is unknown. Body-fill is part of `recall`, not a `get`, so it never logs a
  fetch / pollutes the demand signal. Pure read-path — no migration. (Tests `test/recall-body.test.js`.)
- **`remember(id, text, { meta })` — sealed opaque-metadata passthrough.** An arbitrary caller dict
  (`{ sessionId, tag, … }`) stored verbatim and returned untouched by `get`/`recall` (as `.meta`),
  so litectx can stand in as a generic key-value memory store. Stored in a **new non-FTS sibling table
  `mem_meta`**, so it is **sealed by construction** — in no FTS table, hence never tokenized, searched,
  or scored (a term living only in `meta` can't make the memory recallable). The first memory-tier
  migration, and the most additive kind: a `CREATE TABLE IF NOT EXISTS` (old DBs gain an empty table,
  no backfill). Re-`remember`ing without `meta` clears any prior; `forget`/episode-prune drop it.
  Guidance: small structured tags, not payloads — park large blobs in `stash`. (Tests
  `test/recall-meta.test.js`, including the seal and the embeddings-tier ranking path.)
- **`liteCtxAsStore(lc)` — mount litectx as a host `Store`.** A free function adapting a `LiteCtx` to
  the four-method `{ store, search, get, delete }` shape a runtime (e.g. bareagent's `Memory`) mounts,
  projecting to `[{ id, content, metadata, score }]` — so swapping a substring-scan backend for litectx
  is a one-line change, host code unchanged, gaining ranked graph-aware recall. Copies the host shape
  (no host import). The adapter mints a namespaced id, searches **one kind** for comparable scores
  (default `fact`), inlines content via the body flag, and round-trips the full metadata dict through
  the sealed passthrough. Give each sub-agent its own `dbPath` for isolation. (Tests
  `test/memory-store.test.js`.)

### Fixed
- **A raw NUL byte in `src/store.js`** (the `chunkKey` separator was authored as a literal `\0` instead
  of the escape) made the entire file read as **binary** — `grep`/`ripgrep` silently skipped it and
  `git diff` reported "Binary files differ". Shipped that way since 0.8.0. Replaced with the two-char
  `\0` escape (runtime-identical); guarded by `test/source-hygiene.test.js` (scans `src/*.js` for raw
  NUL).

## [0.9.0] — 2026-06-12

The graph becomes directly addressable — recall and impact were always *views*; now the substrate has accessors.

### Added
- **`getNode(id)` + `related(id, opts)` — the graph-substrate accessors (R-G1 / R-G2).** The graph is
  first-class public API; recall and impact are *views* over it, and now there's a direct accessor.
  `getNode` describes a node's *structure* (its `chunks`/symbols + **exact** import-edge counts) — the
  counterpart to `get`, which returns the body; kind-agnostic (written memory = a zero-chunk, zero-edge
  node). `related` walks the persisted `import` graph by `dir` (`out`/`in`/`both`) and `hops` (default
  1, capped at 3) — deduped, nearest-hop-wins, `via`-tagged. `edge` is a **generic type** so future
  non-code edges (`derived_from`/`supersedes`, for a contextgraph view) slot in with no migration.
  Tested seam invariant: `getNode.edges.imports === related(out,1).length`. **API-only** (§10.5).
  (POC `poc/graph-substrate-poc.mjs`; tests `test/graph.test.js`; example consumer
  `examples/graph-view/` — a zero-dep human code-map. Design:
  `docs/plans/2026-06-12-graph-substrate-design.md`.)

## [0.8.0] — 2026-06-12

The stash-cleanup verb, and a clean memory/scratch seam.

### Added
- **`evict(id | { olderThan, maxCount })` — the stash-cleanup verb (R-C4 / R-G7).** The runtime's
  deleter for parked payloads: `evict(id)` drops one; `{ olderThan }` (epoch-ms floor) drops anything
  parked before it; `{ maxCount }` keeps only the newest N and drops the rest (both policies compose —
  age first, then count). **API-only** (§10.5, like `stash`/`peek`) and **stash-only by construction** —
  it touches only the `stash` table, so a bulk age/size sweep can never reach a durable `fact`/`episode`.
  The runtime owns the *policy* (which/when); litectx owns the *delete*. (POC `poc/evict-poc.mjs`; tests
  assert the *evict-never-touches-memory* and *forget-can't-reach-stash* invariants.)

### Changed (BREAKING)
- **`forget` is now memory-only.** Previously `forget(id)` would also delete a same-id `stash`; that
  fallthrough is removed — stash deletion moved to the dedicated `evict` verb above. This keeps the
  model-facing "drop knowledge" verb (`forget`) and the runtime-only "reclaim scratch" verb (`evict`) on
  opposite sides of the §10.5 surface line, and makes "a bulk sweep can never harm a durable fact"
  structural. **Migration:** replace any `forget(stashId)` with `evict(stashId)`. (Blast radius ~zero —
  `stash`/`evict` are library-only orchestration plumbing with no live consumer yet.)

## [0.7.0] — 2026-06-12

The context-primitive release. Adds the first two CE *render* verbs — `compress()` (R-C7 rank-tiered
render: verbatim / signature / drop) and `peek()` (R-I3 head+tail preview, the read-half of `stash()`) —
and settles the consumption-surface question for all three (library/orchestration verbs, not MCP). No new
dependencies; the deterministic BM25 core and every quality gate are unchanged.

### Added
- **`compress(node, { level })` — the R-C7 rank-tiered render primitive.** Given a graph node (a code
  chunk `{ text, format, symbol? }`) and a level, returns its text at one of three fidelities:
  `verbatim` (the full body), `signature` (the declaration header + its doc, implementation body
  elided), or `drop` (a `name …` marker). A caller — or a future `assemble()` — picks the level by
  rank: top-N verbatim, the next tier signature, the long tail dropped. A **pure render view** over the
  chunk text: no DB, no ranking, no weights (exported from the library, `import { compress }`; not an
  MCP verb — a render mechanic the host loop performs, like `stash`/`peek`). The signature tier extracts
  via **tree-sitter** (cut at the def's `body` field), which keeps `export`/`async`/decorators/generics/
  multiline params where a naive line-slice mangled them (99% vs 32% on 303 real defs); it preserves a
  JS/TS JSDoc above the header and re-attaches a Python docstring below it, and **wraps a bare method
  chunk in a synthetic class** so methods — ≈38% of real symbols, which don't parse standalone —
  compress too. **Measured on 627 real symbols (litectx JS + OpenSpec TS + aurora PY): signature saves
  ~82% of bytes with the doc kept, 0 unparseable.** Unparseable content (markdown, a preamble chunk)
  falls back losslessly to verbatim. 16 tests; design validated in `poc/rc7-compress-sig-poc.mjs`.
- **`peek(id)` — a head+tail preview of a stashed payload, without rehydrating it (R-I3 handle /
  lazy-load).** Where `get(id)` returns the whole parked blob, `peek` returns only
  `{ id, bytes, head, tail, createdAt, truncated }`: a fixed-length prefix *and* suffix (the conclusion
  — exit code, failing frame, closing structure — lives at the end), the true octet size, the parked-at
  time, and whether a middle span is elided. The agent reasons over the handle and `get`s the full body
  only if it decides it needs it. Head+tail borrows the structural half of SmartCrusher's start+end
  split (not the full-scan anomaly-keep, which stays an R-C7 concern). **Stash-only** — `recall` owns
  ranked retrieval over memory; `peek` carries no weights. The win is the **bounded result** (only
  ~head+tail bytes reach the caller, so the payload stays out of the context/token budget) — *not* a
  DB-time win: SQLite reads the column to slice it, so peek's compute scales with payload size (measured
  ≈`get`, slower past a few MB). 6 integration tests; design validated in `poc/ri3-handle-poc.mjs`.

### Changed
- **`stash()` / `peek()` are library-API only, by design** (clarifying 0.6.0's "not yet wired to
  CLI/MCP"). Parking and previewing a payload are runtime mechanics the host loop performs, not calls a
  reasoning model makes; the MCP surface stays the model's verbs (recall/remember/impact). Documented in
  `litectx.context.md` and the CE PRD §10.5 (consumption surface — `import` vs MCP).
- **A symbol's chunk now carries its own leading doc-comment.** The chunker previously let a JS/TS
  JSDoc block (a sibling node *above* the `function`/`class`) orphan into the file `preamble`,
  dissociating a symbol from its own documentation; Python docstrings (inside the body) were unaffected.
  Each def chunk now extends upward over an immediately-adjacent comment block (a blank line breaks the
  association). **This exists to unblock the R-C7 `compress()` signature+docstring render tier** — for
  JS/TS the JSDoc must ride in the chunk body to render the signature tier — and that is its *only*
  justification. **It does not improve recall.** *Lexical:* 0/3 on real OpenSpec TS (the earlier
  "0/2→2/2" came from a crafted bench with doc-exclusive sentinel queries; real queries share vocabulary
  with the code body, and the named-chunk-over-preamble tie-break already localizes correctly). *Semantic:*
  also a wash — the embeddings tier indexes the raw whole file (file-level, so this is a no-op there); at
  symbol granularity the doc adds **−0.003 MRR** on fair name-derived queries (`poc/rc7-doc-embed-poc.mjs`,
  229 real symbols), the +0.248 MRR upper bound being an artifact of doc-derived queries. **File-level
  ranking byte-identical** (aurora 0.552 / gitdone 0.425 unchanged). Evidence: `poc/rc7-compress-real-poc.mjs`,
  `poc/rc7-doc-embed-poc.mjs`; 2 new regression tests.

## [0.6.1] — 2026-06-11

Clears the optional-tier CVE chain flagged in 0.6.0's known issues. No change to the deterministic
BM25 core, the public API, or any quality gate — embeddings recall is byte-identical (the model is
pinned to the same int8 quantization the tier was calibrated against).

### Changed
- **Optional embeddings dependency migrated `@xenova/transformers` → `@huggingface/transformers`
  (v4).** The successor package's `onnxruntime` drops the abandoned `onnx-proto` pin, and its
  `protobufjs` floats to a patched release — **`npm audit` is now clean (was 1 critical + 3 high, all
  in the optional tier)**. The embed call pins `dtype: "q8"`: transformers.js v3+ changed its default
  from int8-quantized to fp32, which silently regressed paraphrase recall (bench para MRR 0.574→0.532,
  under the floor) and quadrupled the model download; `q8` reproduces the calibrated model exactly
  (para **0.574** held, morph 0.889, exact 1.000 — 0 gate failures) and the documented ~23 MB
  footprint. Install string is now `npm i @huggingface/transformers`; the `pipeline("feature-extraction")`
  API is otherwise unchanged.

## [0.6.0] — 2026-06-11

The restorable-compression release. Adds `stash()` — a keyed agent-context store separate from the
searchable memory core — plus security hardening and review-driven cleanups. No new dependencies; the
deterministic BM25 core and every quality gate are unchanged.

### Added
- **`stash(id, text)` — a keyed agent-context store (R-C4 restorable compression).** Park a large
  payload (a tool result, a fetched page, a file dump) out of the context window keeping only the
  cheap `id` handle; `get(id)` rehydrates it verbatim and `forget(id)` evicts it. A stash is **not
  memory**: it lives in no FTS table, so `recall` never surfaces it (on any kind), it is **never
  auto-pruned** (a restore always works), and it's reached only by exact id. The first citizen of the
  "agent context" domain, kept structurally separate from the searchable memory core. Library API for
  now (not yet wired to the CLI/MCP surfaces). 6 integration tests.

### Changed
- **Internal cleanup (no API or behavior change).** Removed dead `Embedder` members (`embedMany`,
  `dim` — uncalled/unread, not part of the injectable-embedder contract). De-duplicated the
  written-kind nominee path: `Store.knnCandidates` now reads each candidate's vector from its
  existing `file_embeddings` join instead of issuing a second query, with the BLOB→Float32Array
  decode shared via one `blobToVec` helper. Results byte-identical (KNN-union tests unchanged).

### Security
- **`Store.forgetMemory` now refuses an empty selector** (defense in depth). A selector-less bulk
  forget degraded to `DELETE … WHERE 1=1` and wiped **all** written memory; the public `forget()`
  wrapper already guarded this, and the store layer now enforces it too, so the destructive default
  is unexpressible regardless of caller (the only "delete everything" is the explicit `reset()`).
  Regression test added. Found in a security audit of the memory surface (2026-06-11); the path was
  unreachable via the public API, so this hardens the lower layer rather than closing a live hole.

### Known issues
- The **optional** embeddings dependency `@xenova/transformers` pulls a transitive chain
  (`onnxruntime-web` → `onnx-proto` → `protobufjs`) carrying known advisories (1 critical + 3 high,
  all `protobufjs`), reachable only when the tier parses an ONNX **model file**. The deterministic
  BM25 core — the library default, with graceful fallback everywhere — pulls none of it. Planned
  fix: migrate the optional dep to the maintained `@huggingface/transformers` (v4), whose newer
  `onnxruntime` drops that chain, and pin the model revision.

## [0.5.0] — 2026-06-11

The semantic-by-default release. Embeddings now ship **ON by default on the CLI and MCP surfaces**
(the ways agents actually use litectx), with graceful BM25 fallback when the model dep is absent.
Validated by `poc/recall-litmus*` across litectx/aurora/gitdone: embeddings lift natural-language
code recall ~+0.2 MRR and are near-essential for memory (paraphrase 0.000→0.574). The deterministic
BM25 + spreading core is unchanged — every quality gate is byte-identical.

### Added
- **Embeddings ON by default on the CLI and MCP** (`bin/litectx.js`, `bin/litectx-mcp.js`); pass
  `--no-embeddings` for the BM25-only base. The **library `LiteCtx` default stays `false`** (explicit
  opt-in for embedders), so lib consumers, tests, and the BM25 gates are unchanged. `@xenova/transformers`
  moved `peerDependency` → `optionalDependency` so `npm i litectx` auto-installs it best-effort (that's
  what makes default-on real) without failing the install if the native build can't.
- **Graceful embeddings fallback.** If `@xenova/transformers` can't load (absent / build failure), litectx
  disables the tier for that instance, warns once to stderr, and continues on BM25 — so neither a bare
  install nor CI (which runs without the optional dep) ever crashes. Covers all three embed sites
  (index, recall query, `remember`).
- **CLI `help` / `--help` / `-h` and a bare `litectx`** now print usage to **stdout and exit 0**
  (previously the only way to see usage was to trigger an error, which printed to stderr and exited
  1). Bad invocations still print usage to stderr and exit 1.
- **Output-column legend in the usage text.** `recall`/`recent` rows are terse tab-separated columns
  (`score  kind/format  path  → chunk-symbol:start-end  git:Ncommits/age`, etc.); the legend explains
  them without touching the data rows, so `| awk`/`cut` pipelines stay clean. Documentation only — no
  table rendering or dependency (presentation for the agent surface stays at the agent, not the tool).

### Changed (docs)
- **Corrected the embeddings cost figures and reframed the default.** The "15–19s cold latency" in
  CLAUDE.md / PRD §3.3 + §8 was aurora's **torch** cold-start, mis-borrowed — measured transformers.js/ONNX
  is **~2.1s first-ever download · ~0.72s cached load · ~6ms warm**, and the model is **~23 MB** (not 90 MB).
  Embeddings is now framed as **off-by-default only for a lean/offline base install, but strongly
  recommended — and near-essential for the memory primitive** (paraphrase recall 0.000→0.574); the real
  opt-in cost is the dependency + index-time embedding, not query latency. Validated by `poc/recall-litmus*`
  on litectx/aurora/gitdone (embeddings +~0.2 MRR on natural-language code queries; free LLM query-expansion
  recovers ~90–95% and erases misses). Added embedding-model candidates to the aurora borrow-ledger
  (`jina-embeddings-v2-base-code` realistic; `nomic-embed-code` not adoptable for a JS lib — too large,
  the competitor only ships it by compiling into a static binary).

## [0.4.0] — 2026-06-11

The access-log tier release. `recentActivity()`, `promotionCandidates()`, and trust columns ship as
a version, and an **optional Claude Code integration** lands in-repo (`integrations/claude/`): an
LSP-free pre-edit `impact()` hook and a SessionStart index-warmer, with the generic stdio MCP server
documented for any client. Library ranking is byte-identical to v0.3.0 — these are read views and
tooling, not new scoring.

### Added
- **Claude Code integration (optional, `integrations/claude/`).** Opt-in, Claude-Code-specific hooks
  plus a note on the generic MCP server. `pre-edit-impact.mjs` is a `PreToolUse:Edit` hook that, for
  the enclosing symbol of an edit, surfaces litectx `impact()` — callers, reference count, low/med/high
  risk bucket — as `additionalContext`: the LSP-free replacement for a language-server pre-edit check.
  It resolves the enclosing symbol by indentation/block scope (a one-line local can't shadow the real
  function; a method isn't lost to its class), is best-effort, and **never blocks the edit**.
  `warm-index.sh` is a `SessionStart` hook that incrementally re-indexes the current repo so recall
  stays fresh (silent, non-fatal). The `README.md` documents registering the **generic** stdio MCP
  server (`bin/litectx-mcp.js`, any MCP client) globally so it auto-scopes to the working repo.
  Nothing in the library depends on any of this; it ships in `files` so adopters can wire it up.
- **Slice 5c — trust columns on written-memory recall hits (access-log tier, view #2).** Fact/episode
  hits now carry `provenance` (`human`/`agent`), `use` (`'recall'` demand count, fetches excluded), and
  `occurredAt` (episode timestamp) — the written-memory analog of the `git` grounding field:
  **surfaced for the caller to weigh, never scored.** Ranking stays pure relevance (BM25 + spreading),
  byte-identical on every bench. The original plan — a trust/stability *tie-breaker* — was **falsified
  by two POCs** and re-scoped to exposure: `poc/trust-tiebreak-poc.mjs` showed code-side stability
  no-ops on exact ties (code files almost never tie) and pollutes repo-dependently on any band (aurora
  0.552→0.222), and `poc/trust-facts-poc.mjs` showed facts don't tie either *and* that forcing
  trust-first buries a better-worded answer (a stronger-BM25 `agent` fact rightly outranks a `human`
  one). The reframe: `provenance` is a **validation** axis, not quality (an agent fact may be true,
  awaiting HITL), and a fresh effective memory has `use: 0` — ranking on either is a who-said-it /
  popularity prior. So litectx hands the agent the columns and never editorialises via rank;
  recall-count still drives `reviewCandidates`/`promotionCandidates`, never search order. Exposed on
  all three surfaces (hit fields · `litectx recall` trailing column · MCP `recall` hits + tool-desc).
  The per-chunk churn signal stays in `recentActivity` (5a), not on recall. 5 integration tests
  (columns present/correct, `use` counts recall-only, the never-reorder guarantee, episode
  `occurredAt`, code carries nothing), mutation-checked. **The access-log tier (5a/5b/5c) is now
  complete.**
- **Slice 5b — `promotionCandidates()`: the episode promotion ladder (access-log tier).** Episodes
  are the agent's ephemeral scratchpad (its own synthesized gotchas); they graduate by **use** into
  durable facts. `promotionCandidates(threshold = 10)` returns agent-written `episode`s recalled at
  least `threshold` times within a **30-day rolling window**, most-recalled first — the agent-side
  first rung. The consumer's agent reads each (`get`), distils a `fact` via `remember(kind:'fact')`,
  which then rides the existing `reviewCandidates(5)` → human-validate path (litectx **flags, never
  summarizes** — no extraction LLM). The count gates **distillation, never ranking** (a hot episode
  never rank-boosts — the §4 feedback loop stays forbidden; mirrors `reviewCandidates`, with a higher
  default threshold since episodes are noisier). Two ephemerality rules keep the scratchpad bounded:
  episodes >30 days **soft-decay** out of the candidate set, and each new episode `remember()`
  **auto-prunes** (hard-deletes, cascading text/embedding/recall-log) episodes past the window —
  self-bounding, no cron. Anything that mattered became a fact, and facts never prune, so nothing
  earned is lost. Pruning runs *before* the write so an explicitly-authored (even backdated) episode
  is always honored. Exposed on all three surfaces: `ctx.promotionCandidates()`, `litectx promotions
  [--threshold <n>]`, and the MCP `promotions` tool. POC-first validated the ladder composes through
  the real API (`poc/promotion-ladder-poc.mjs`); 5 integration tests (gate + 3 exclusions, threshold
  asymmetry, self-prune cascade, full ladder, ranking isolation).
- **Slice 5a — `recentActivity()`: the "what was I working on" view (access-log tier).** A new
  isolated read returning the code/doc chunks litectx most recently *witnessed* edited, newest
  first, within a recency window (`days` default 7, or an explicit `since`; `limit` default 20).
  Each row is a chunk — `{ id (file path), symbol, kind, lastEditedAt, edits }` — where `edits`
  counts the distinct index passes (sessions) that changed it; a file's anonymous chunks collapse
  to one per-file row. The edit stream is built **at index time**: each incremental `index()` diffs
  every new chunk body against the stored `nodes` and logs the new/modified ones to a new
  `chunk_edits` table. A **cold first build or `force` rebuild records nothing** (mass-loading isn't
  editing), so the view reflects only what litectx watched. Exposed on all three surfaces:
  `ctx.recentActivity(opts)`, `litectx recent [--since <days>] [-n <n>]`, and the MCP `recent` tool.
- **The witnessed-edit signal ships here, and *only* here.** Folding edit-activation into recall as
  a re-rank weight was **POC-falsified as repo-dependent** (`poc/access-bench.mjs`: lifts aurora,
  pollutes litectx — base-level activation is topic-blind, floating the same hot chunks for every
  query), so the edit→recall re-rank ships at zero. `recentActivity` reads the `chunk_edits` log and
  never the ranking path, and writes nothing to the recall audit log (it is not a demand signal).
  Validated end-to-end on three real repos (`poc/recent-activity-eyeball.mjs`): clean tree-sitter
  symbol-grain rows, distinct from git's coarse hunk-context.

## [0.3.0] — 2026-06-11

The paraphrase release. A single, focused recall improvement on the opt-in **embeddings tier**:
for written memory (`fact`/`episode`), cosine similarity now **nominates** candidates instead of
only re-ranking what the lexical gate already found — so a zero-shared-term paraphrase ("money
back" → a refunds fact) is reachable at all. This closes the documented hole the 0.2.0 release E2E
grounded (the tier could re-rank the FTS pool but never reach outside it). The default deterministic
**BM25 + spreading** core is byte-for-byte unchanged — all three code gates are identical to the
0.2.0 baseline, and `code`/`doc` recall is untouched (the union is written-kinds-only). No new
production dependencies. Pre-1.0: the API may still evolve.

### Added
- **Slice 11 — KNN union: paraphrase recall for written memory (embeddings tier).** For
  `fact`/`episode` with the tier on, cosine now **nominates** candidates instead of only
  re-ranking what the lexical gate found: up to 8 stored vectors nearest the query
  (`Store.knnCandidates`) are unioned into the BM25 pool before fusion, entering at the pool's
  score floor so lexical hits keep their head start. This closes the documented hole the 0.2.0
  release E2E grounded — a zero-shared-term paraphrase ("money back" → a refunds fact) was
  unreachable even with embeddings on, because cosine could only re-rank the FTS-matched pool.
  **POC-swept before building** (`poc/knn-union-poc.mjs`, real model, K × threshold grid):
  K=8 with **no admission threshold** is the data's pick — true-paraphrase cosines run low, so
  any threshold only kills true answers (T=0.25 already halves para MRR), while the k-cap +
  fusion keep weak nominees down; the one boundary kept is *strictly positive* cosine (zero or
  negative similarity is no evidence — verified live: off-topic queries score negative against
  unrelated facts and return empty). **Bench (memory-facts, tier on): para MRR 0.000 → 0.574
  (top-3 83%), morph 0.722 → 0.889 (the two stemmer-resistant morphs now nominate
  semantically), exact holds 1.000.** The bench's `--embeddings` pass graduates from
  informative to **gated when it runs** (`embFloors`: exact 0.8 / morph 0.85 / para 0.55,
  mutation-checked; still skipped when the optional model dep is absent, same discipline as the
  repo corpora). `code`/`doc` stay strictly gate-then-rerank — their recall path is unchanged
  (all three code gates byte-identical) and the scan cost stays bounded to written memory
  (linear by design at lite scale; `sqlite-vec` remains the named escalation). Limits,
  documented: nomination requires the vector to exist (a fact written with the tier off never
  nominates until re-remembered with it on), and an off-topic query may surface weakly-similar
  facts ranked low. 8 integration tests (synonym-stub embedder; 113 total — 1 pre-existing
  missing-dep test now self-skips where the model is locally installed); `tsc` clean.

## [0.2.0] — 2026-06-10

The write release. litectx graduates from a read-only code/doc index to a **write-capable memory
across kinds with its consumption surfaces in the box**: the `remember`/`forget` write path
(facts, episodes, direct docs — provenance, audit log, HITL `reviewCandidates`), porter-stemmed
written-memory recall, **chunk-granular recall** (every hit carries the matching
function/section pointer), **`get(id)` body access** (written memory verbatim, files fresh from
disk), the opt-in **embeddings tier**, and two thin adapters over the same public API — the
**CLI** (now write-capable) and a zero-dependency stdio **MCP server** (`litectx-mcp`). Also
fixes a 0.1.0-era `index({ force: true })` bug that destroyed written memory (unreachable in
published 0.1.0, which shipped the read surface only). No new production dependencies —
the MCP server is hand-rolled stdio JSON-RPC. Pre-1.0: the API may still evolve.

### Added
- **Slice 10 — MCP surface + CLI write parity.** litectx now ships **two thin adapters over the
  same public API** — the consumption surfaces that make the memory usable without writing a line
  of integration code, while the library stays cleanly importable (nothing in `src/` knows either
  surface exists; `import { LiteCtx } from "litectx"` loads zero surface code).
  - **`litectx-mcp`** (second bin): a **hand-rolled stdio MCP server** — newline-delimited
    JSON-RPC 2.0, client-spawned, NOT a daemon (the "no service tier" rule holds), **zero new
    dependencies** (no SDK: the protocol loop is under 100 lines, below the external-dependency
    bar). Exposes the six public operations: `index` / `recall` / `impact` / `get` /
    `remember` / `forget` (the core options each — advanced lib options like pathspec-scoped
    indexing, kind arrays, and `occurredAt` backdating stay lib-only; the surfaces are thin
    adapters, not option re-exports). Tool failures return `isError` results (in-band, the agent
    self-corrects), protocol errors are reserved for malformed JSON-RPC, stdout is protocol-pure,
    and responses may legally return out of order (clients match by id). The audit-log defaults
    stand over MCP with **no opt-out exposed**: an MCP client is a live agent — exactly the demand
    the log exists to capture; dashboards and batch tooling should use the lib or CLI instead.
    POC-validated against a real client (Claude Code via `--mcp-config`) before building; the
    shipped bin re-verified the same way (full write loop, verbatim round-trip).
  - **CLI write parity**: `litectx remember <id> [text...] [--kind fact|episode|doc]
    [--by human|agent]` (body from arguments or piped stdin — `git log -1 | litectx remember
    ep:release`), `litectx forget <id>` (or bulk via `--kind` / `--by`; exits 1 when nothing
    matched), `--embeddings` on `index`/`recall`/`remember` (the opt-in semantic tier from the
    command line), and `--no-log` on `recall`/`get` (the demand-signal opt-out, closing slice 9's
    known item 2).
  - 7 integration tests that spawn the real server binary and speak JSON-RPC over stdio
    (105 total); `tsc` clean; all three bench gates unchanged (no `src/` change this slice).
- **Slice 9 — `get(id)` body access + tagged fetch logging.** `ctx.get(id)` fetches one stored item's full record by id — the read counterpart to `recall` (recall returns ranked *pointers*; `get` returns the *thing itself*), and the prerequisite for MCP (a recall tool returning fact ids with no way to read their text is useless — PRD §15). **Any id works:** a written-memory id returns the text **verbatim as remembered** — backed by the new `mem_text` table, because the FTS body is a processed *searchable surface* (`indexBody` folds path tokens + camel parts) and a written row has no file behind it to re-read; an indexed file's repo-relative path returns the file **read fresh from disk** (the index is not a file cache; `text: null` only when the file vanished since the last `index()`). Returns `{ id, kind, format, source, provenance, occurredAt, text }`, `null` for unknown ids; sync (no embedder involved). **Fetch logging is a tagged weak signal, never demand** (the demoted fetch-toll, PRD §14 #4): `recall_log` gained an `action` column (`'recall'` | `'fetch'`); each `get` logs `action: 'fetch'`, and the demand readers (`recallCount`, `reviewCandidates`) now filter to `action = 'recall'` — you fetch what recall just returned, so counting fetches as demand would double-count every retrieval. Nothing scores the tag yet; it earns weight (if any) at the action-signal bench. `get(id, { log: false })` opts out, same contract as `recall`. `remember` upserts the raw text alongside the row; `forget` drops it (no orphans). **Schema self-heal extended** (additive, data preserved): a pre-slice-9 db gains the `action` column via `ALTER` (pre-existing rows were all real recalls, so the `'recall'` default is the true value), and a pre-slice-9 written row with no `mem_text` degrades to its stored FTS body — never `null`, never dropped. CLI: `litectx get <id>` (metadata → stderr, body → stdout, so it pipes clean). All gates byte-identical (aurora 0.552 / gitdone 0.425 / memory 1.000·0.722·0.000-pinned / impact 0+0); 98 tests (+10 here, +1 with the fix below), `tsc` clean.

### Fixed
- **`index({ force: true })` no longer destroys written memory** (caught by the slice-9 validation round — a live probe, the same way slice 8's bugs were found). A force pass used to call `Store.reset()` — scorched earth — silently deleting every fact/episode/direct doc, their raw text, their embeddings, and the whole recall log. That contradicted the documented reconcile-seam contract ("written memory survives every `index()` pass — structurally") and the store's own self-heal rule ("only ever drop re-indexable data"): written memory is precisely the data with no file behind it to rebuild from. `force` now calls the new `Store.clearIndexed()` — it drops only file-sourced data (file `docs` rows, `file_index`, `nodes`, `edges`, `git_sig`, and file embeddings scoped by `file_index` keys) and preserves written memory (`mem`, `mem_text`, direct `docs` rows, written embeddings) and `recall_log` (append-only demand history). `reset()` remains for the ≤0.1.0 self-heal, where it is correct — such a db predates the write path and can hold nothing unrecoverable. Regression test pins survival of the row, raw text, embedding, and demand history across a force pass.
- **Slice 8 — chunk-granular recall (`hit.chunk`) + the `log: false` demand-signal opt-out.** Every recall hit now carries a **`chunk` pointer** — the function / class / md-section *inside* the file that best carries the query terms (`{ symbol, nodeType, startLine, endLine } | null`): a function pointer beats a file pointer (PRD §14 #4 — quality motivation only, explicitly NOT capture). **Ranking is untouched by construction:** the pointer is attached *after* ranking, only to the final returned hits (≤ `n` per kind, never the pool), and **localizes, never reorders** — both recall gates byte-identical (aurora 0.552 / gitdone 0.425), memory + impact gates unchanged. Localization is structural, no weights (store.`attachChunks`): both sides identifier-split the same way as indexing (`splitIdent`), score = distinct query terms present in the chunk (symbol + body) — plus the one non-obvious rule, **caught by a live probe on litectx itself**: chunks nest (file/preamble ⊃ class ⊃ method ⊃ arrow), and a container's term set is a superset of its children's, so naive max-count *always* returned the whole class (a 455-line `Store` pointer instead of the 41-line `attachChunks` method — the file-pointer problem again at class scale). Shipped rule: **the winner may not strictly contain another scoring chunk** (a container still wins when the match genuinely lives in container-level code); ties prefer named over anonymous, then smaller span; an anonymous winner (arrow/lambda) is labeled with its nearest named container. `chunk: null` is honest: written memory has no chunks (the row IS the unit — facts/episodes/direct docs), and a match carried only by filename/path tokens names no chunk. The CLI prints the pointer as a `→ symbol:start-end` column. **`recall_log` now records each hit's chunk `symbol`** (nullable column; schema-on-create, table is unreleased) — recalled-and-edited can now join at the **same grain** once the access-log tier's edit-bind lands (§14 #4: file hash = trigger, chunk diff = attribution). **`recall(q, { log: false })`** closes the flagged open decision: the recall log is a **demand signal**, so consumers whose queries aren't real demand — dashboards, CI checks, batch tooling, read-only db opens — opt out instead of polluting the future activation fuel (default `true`; both flat and grouped modes). **Schema self-heal on open** (found when the stale pre-slice-7 dev db crashed `index()` with *"table docs has no column named source"* — the exact crash every 0.1.0 adopter would hit on upgrade, since `CREATE IF NOT EXISTS` leaves stale tables in place): the `Store` constructor now inspects the live schema — a `docs` table without `source` predates the write path, **cannot contain written memory**, only re-indexable files → rebuilt; a `recall_log` without `symbol` is column-additive → `ALTER`, log preserved. The rule: an upgrade that can preserve data does; one that can't only ever drops re-indexable data. +8 tests (code chunk = the *second* function in a file, md section by heading, filename-only match → `null`, **class never beats its own method by aggregation**, written memory → `null`, `log:false` skips both modes, the log records the symbol, **pre-0.2 db self-heals instead of crashing**) — **87 total**; typecheck clean.
- **Slice 7b — written-memory stemming (PRD §5.1): facts/episodes get their own porter-stemmed FTS table.** Closes the gap the new `bench:memory` gate measured: FTS5 has no stemming, so a fact stored as *"refunds…"* was **never** found by *"refund policy"* (morph MRR 0.000 — total, since the FTS gate is lexical and a zero-match item never reaches ranking). **Measured before decided:** porter on the one shared `docs` table lifted morph to 0.722 but **broke the aurora code gate** (0.552→0.530), regressed multis (0.457→0.431) and collapsed gitdone P@1 (25%→15%) — in code, word-forms are distinct *symbols* (`token`/`tokens`/`tokenize`), so stemming dilutes identifier precision; rejected by the every-repo rule. (Aurora grounding: aurora ships porter on everything, but only as a *stage-1 gate* re-scored by a separate ranker; litectx's FTS table is gate **and** ranker — "stem the gate, rank exact" is the documented future option for code, not built.) **The shipped design:** a second FTS table `mem` (`tokenize='porter unicode61'`) holds `fact`/`episode` rows, routed by kind in `search()`/`writeMemory()`; `code`/`doc` — including *direct-written* docs, so one kind stays one ranking domain — remain on the unstemmed `docs` table, and since kinds never share a ranking, no BM25 score ever merges across tables. `forgetMemory` covers both homes; `reviewCandidates` reads `mem`; `count()`/`size()` = both tables (observable behavior unchanged). **Result: morph 0.000 → 0.722** (all inflectional cases fixed; the 2 residual misses are derivational/compounding, beyond a stemmer), exact holds 1.000, para stays 0 (embeddings-tier territory), **code/doc recall byte-identical** (aurora 0.552 / gitdone 0.425). The bench's `expected` pin tripped on the move as designed and morph **graduated to a floor (≥0.7)**. +2 tests (stemmed fact/episode round-trip across inflection; the deliberate doc-stays-exact boundary) — 79 total; typecheck clean.
- **`bench:memory` — the written-memory recall QUALITY gate (§11.3).** Slice 7's tests prove round-trip *survival*; this proves *ranking*. Committed corpus **in the dataset** (24 facts + 5 episodes, `poc/datasets/memory-facts.mjs` — no local checkout needed; pure-memory mode, no `index()`), 32 queries labeled **exact / morph / para**, per-category MRR/P@1/P@3, floors + honesty pins (`expected` — a category that *moves* fails until consciously updated), and a mechanical **label audit** (exact must share ≥1 keyword with the target's indexed text; morph/para must share 0 — mislabels fail the run). Mutation-checked three ways (mislabel → audit fails; impossible floor → fails; stale `expected` → fails). First run: exact 1.000 / morph 0.000 / para 0.000 — the morph zero being the finding that drove slice 7b. Optional `--embeddings` pass (informative, never gated). Porter probe + the porter-everywhere four-repo run recorded in `poc/RESULTS.md`.
- **Slice 7 — the write path (`remember` / `forget`): facts, episodes, and direct docs (PRD §3.2).** litectx becomes a write-capable **memory across kinds**, not just a code/doc index. Knowledge that isn't a file enters via **`await ctx.remember(id, text, { kind, format?, by?, occurredAt? })`** — `kind ∈ {fact, episode, doc}` (a FAQ with no file on disk is a first-class `doc`); `id` is the caller's key (upsert + forget handle; namespacing like `"fact:auth-uses-jwt"` recommended); content is stored **whole** (never chunked — the caller controls granularity). **`ctx.forget(id)`** deletes by key; **`ctx.forget({ kind?, by? })`** bulk-invalidates by query (e.g. drop every agent-asserted fact). **Three orthogonal axes, never conflated:** `kind` (memory type → retrieval semantics), `format` (content form), and two who/how fields — `source` = HOW it entered (`file` via `index()` | `direct` via `remember()`; internal, the caller never passes it) and **`by`** = WHO asserted it (`"human"` | `"agent"`, default agent — the trust axis, stored as `provenance`). `occurredAt` (epoch ms, default now) is **constitutive for episodes only**; facts ignore it (a durable assertion has no "when"). **The reconcile seam is structural, not guarded:** written rows never enter `file_index`, and `index()` computes its deletes solely from `file_index` keys — so written memory provably survives any scoped, full, or real-sweep `index()` pass. `forget` is scoped to `source='direct'`, so it can never touch an indexed file. **Recall works across all kinds for free** (the engine is kind-agnostic; BM25, + cosine when the embeddings tier is on — `remember` embeds on write) — but **no spreading** (facts/episodes have no import edges) and **no recency/decay scoring yet** (that is the access-log tier; the fact 0.02 / episode 0.40 decay rates are PRD §4 calibration, deliberately not dead code). **Every `recall()` hit is now logged** to a new `recall_log` table — an audit trail (what agents lean on; where a wrong belief came from) and the genuine **access log** the base-level tier will later score (real retrieval events, not git's edit-proxy). **HITL promotion (review earned by use):** **`ctx.reviewCandidates(threshold = 5)`** returns agent-asserted facts whose recall count crossed the threshold — the consumer shows each to a human who validates (re-`remember(..., { by: "human" })` → durable) or invalidates (`forget(id)`); acting removes it from the set, no "reviewed" flag needed. The count gates *review*, not *ranking* — explicitly not a rich-get-richer feedback loop. litectx ships the mechanism only: **no extraction LLM, no trust funnel, no consolidation** — what becomes a fact and what goes "hot" is consumer policy (litectx is the low-write-bar cold/warm store; an always-injected `MEMORY.md` is the opposite, high-bar regime). Schema delta, no migration: `source`/`provenance`/`occurred_at` columns on `docs`, the `recall_log` table, `fact`+`episode` activated in `KINDS`. **13 integration tests** (`test/memory.test.js`): write→recall round-trip in pure-memory mode (no `index()` ever), the seam (survives scoped + full + real-sweep passes), forget by id/query, indexed-files-untouched, upsert-by-id, the audit log, embeddings-on write (vector stored + tri-hybrid recall, stub embedder), `occurredAt` defaulting (episode→now, fact→null), forget side-table cleanup (no orphan vector/log rows), and `reviewCandidates` (threshold + promotion clears the set). Recall bench **byte-identical** (aurora 0.552 / gitdone 0.425; logging doesn't move ranking); impact gates untouched; typecheck clean.
- **Slice 6 — the embeddings tier (opt-in semantic recall).** The first and only opt-in tier: with `new LiteCtx({ embeddings: true })`, `index()` embeds each file and `recall()` fuses semantic cosine into the BM25 + spreading ranking. **Off by default** — the deterministic core is byte-for-byte untouched (recall gates hold 0.552 / 0.425). Validated end-to-end through the shipped path: gitdone **dual 0.425 → tri 0.647** at w=1.0, exactly reproducing the POC (poc/RESULTS.md). **Design, every choice POC-validated:** **storage** — one float32 vector per file as a `BLOB` in the *same* SQLite db, **no sqlite-vec** (recall is BM25-gated, so cosine only runs over the candidate pool, never the corpus → brute-force is O(pool), sub-ms at any repo size); **representation** — head-truncated file text (a distilled symbol/signature string was a *wash* vs head, so the simpler head ships — the claim didn't pan out); **weight** — 1.0 default, with the held-out repo (multis) confirming **no overfitting cliff** (conservative because the bench is natural-language-only); **model** — `Xenova/all-MiniLM-L6-v2` via transformers.js as an **optional peer dependency**, lazy-loaded (the core install stays one-prod-dep; a missing dep fails loudly, never silently); **incremental** — only changed files are re-embedded, deletes drop the vector, and the query embedding is LRU-cached. New `src/embedder.js` (`Embedder`, `cosine`, both exported); `LiteCtx` config gains `{ embeddings, embedWeight, embedModel, embedder }` (`embedder` injects a custom/stub provider). 9 hermetic tests with an injected stub embedder (storage round-trip, incremental re-embed, delete, fused re-rank, off-path invariant, query cache, missing-dep guard). 64/64 `node --test`; typecheck clean; recall + impact gates green.

### Changed
- **BREAKING (pre-1.0): `recall()` is now async** — it returns a `Promise`, so call sites must `await ctx.recall(...)`. The embeddings tier embeds the query at call time; with embeddings off the work is still synchronous (just wrapped in a resolved promise, no model touched). This makes the public API uniformly async (`index` / `recall` / `impact`). Next release is **0.2.0**.
- **Behavior (pre-1.0): a bare/grouped `recall()` now groups over FOUR kinds.** `KINDS` grew from `["code","doc"]` to `["code","doc","fact","episode"]` (slice 7), so `recall(q)` with no `kind` returns `{ code, doc, fact, episode }` — empty arrays for kinds with no content. Callers that `deepEqual` or iterate the grouped shape see two new (possibly empty) keys; single-kind calls are unchanged.
- **Behavior (pre-1.0): `recall()` is no longer side-effect-free** — every hit appends a row to the `recall_log` audit table (slice 7: the audit trail + future access log). Ranking is unaffected (bench byte-identical) and the write is in the same SQLite file/process, but a recall now performs a small write: relevant if you open the db read-only, or if you diff db bytes between calls. ~~A `log: false` opt-out is **not yet shipped** — flagged as an open decision.~~ Shipped in slice 8: `recall(q, { log: false })`.

## [0.1.0] — 2026-06-09

First functional release — **published to npm** via the OIDC trusted-publishing workflow (`publish.yml` ran green end-to-end on `workflow_dispatch`, finally exercising the publish path; `npm view litectx version` → `0.1.0` confirmed). `0.0.1` was a name-reservation placeholder; **0.1.0 ships the real v1 read surface** — **recall** (kind-scoped BM25 + 1-hop import-spreading) and **impact** (called-by/calling → risk bucket, on-demand, no LSP) over **one shared graph** (TS/JS/Python + Markdown), built on SQLite + FTS5 + tree-sitter + ripgrep. Deterministic core, one production dependency (`better-sqlite3`); embeddings and base-level activation remain opt-in/roadmap tiers. Pre-1.0: the surface is built and CI-gated, but the API may still evolve and the broader context-engineering primitives (write/compress/isolate) are not yet in scope.

### Added
- **README now reflects the shipped v1 surface (was target-shape).** The status moves from *"design / POC stage — not yet shipped"* to **"v1 surface built, pre-release"** (POC gate cleared; recall + impact over one graph, 55 tests, CI-gated; `0.0.1` still a name-reservation placeholder until the first tagged release). The quick-start + result-shape examples are corrected to the **actual** API: dropped the non-existent `embeddings:` config option and `ctx.graph.*` accessors (the substrate is queried via the exported `Store`; ergonomic accessors are 🚧 roadmap), `impact()` shown **async** returning the real `{ symbol, risk, refCount, confirmed, mentions, callers, callees, complexity, defs, hedges } | null`, recall hits carrying `score` + `git` (not a roadmap `activation` field), and the incremental check described accurately (`git ls-files` → `(mtime, size)` fast-skip → content-hash). Roadmap signals (`recency`/`frequency`/`churn`/`activation`) are explicitly marked as the base-level-activation tier.
- **CI + asserted bench thresholds — the foundation hardened before any post-v1 tier (PRD §11.3, LIBRARY_CONVENTIONS §5):** the gates now **fail**, they don't just print, and the convention-mandated CI that was missing now exists. **CI:** `.github/workflows/ci.yml` (push/PR → `npm ci` → `typecheck` → `build:types` → `test`; no lint, per §5 — `tsc` with `checkJs`+`strictNullChecks` already catches the bug class that matters) and `.github/workflows/publish.yml` (manual `workflow_dispatch`, **OIDC trusted publishing** — no `NPM_TOKEN`, idempotent: skips if the version is on the registry and verifies end-state rather than trusting the exit code; `prepublishOnly` builds the types into the tarball). This closes the standing convention requirement *"CI runs `tsc --noEmit` on every push/PR."* **Recall gate graduated:** `poc/bench-lib.mjs` now asserts a committed **ALL-MRR floor** per dataset — a *small epsilon* below the shipped number (aurora ≥ 0.55 vs 0.552; gitdone ≥ 0.42 vs 0.425) — and a regression sets a non-zero exit (mutation-checked: raising the floor above the live MRR flips the gate to exit 1). The corpora are **local checkouts**, so an absent repo is *skipped, never failed* — reported explicitly ("enforced NOTHING" when nothing is present), which is why these stay a **local pre-push gate, not a CI step** (the §5 merge gate is typecheck+build:types+test only). **Impact gate was already asserted** (`impact-bench.mjs` exit-codes on the §7.2 invariants — silent isolations = 0, ISOLATION-accuracy misses = 0); its caller-recall QUALITY stays deliberately un-gated (over/under-count in the caller LIST is informative, not a safety failure) — left untouched. No `src/` change; typecheck clean; 55/55 tests; both benches green (aurora 0.552 / gitdone 0.425; impact 100% recall, 0/0 failures). *One-time setup before the first publish: configure the trusted publisher for `litectx` at npmjs.com.* **Surfaced by the first CI run:** `impact()` has a hard runtime dependency on **`ripgrep` (`rg`)** — absent `rg`, the caller sweep returns nothing and a symbol reads as **0 callers** (a §7.2 false-isolation). Both workflows now install ripgrep before `npm test`, and it's documented as an adopter prerequisite in `README.md` (Install) + `litectx.context.md` (Gotchas + Constraints) — `recall`/`index` don't need it. **Validated end-to-end:** CI was watched **green on a clean runner** (the ripgrep finding was the literal red→green proof; actions pinned to `@v5` ahead of the Node-20 runner deprecation), the recall floor is mutation-checked (raise it above the live MRR → exit 1), and `publish.yml`'s idempotency guard is grounded against the real registry (`npm view litectx@0.0.1` resolves → the publish step correctly *skips*). The **OIDC publish step itself is unproven until the first real release** — it needs the one-time npmjs trusted-publisher config + a version bump; its gates (typecheck/test) and idempotency are proven, the `npm publish` handshake is not (inherently untestable short of publishing).
- **Composing-scenario test — the v1 surface over one graph (`test/composing.test.js`):** pins the doctrine claim the per-view suites don't (CLAUDE.md — "views over the same data, not re-extractions"): `index()` runs **once**, then both views read that single graph. A small app with a real import chain (`handler → auth → crypto`) is indexed once; `recall("…validate session token")` ranks the defining file first, and `impact("validateToken")` on the **same `ctx`, no re-index** reports its def at the very file recall surfaced (cross-view node identity), its callee (`verifySignature`) and both confirmed callers (`handleLogin`/`handleRefresh`). The graph is shown navigable **both directions** — `impact("verifySignature")` links back to `validateToken` as a caller — and every symbol either view names is in the one shared node set (`store.allSymbolNames()`). The closing invariant proves the views are **reads, not re-extractions**: doc / node / edge counts are byte-for-byte unchanged after all the recalls and impacts. A second test pins the realistic handoff (recall a concept → hand the discovered symbol to `impact`). 2 added `node --test` tests (55 total); typecheck clean; recall/impact benches untouched (test-only).
- **Slice 5b — barrel / path-alias anti-false-isolation (PRD §7.2):** closes the one dangerous under-count a name-only caller sweep can't see. A symbol reached only under a **renamed re-export** — `export { default as Panel } from "./widget-impl"`, imported via a tsconfig path alias (`import { Panel } from "@ui"`) — has its definition name appear nowhere outside its def line, so `rg -w` finds **zero** references → a **false isolation** (the §7.2 cardinal sin). `impact()` now resolves it **on demand, still no LSP**: new tree-sitter extractors `chunker.reExportsOf` (barrel `export { local as exported } from`) and `chunker.importBindingsOf`, plus a new `src/tsalias.js` (best-effort `tsconfig.json` `paths`/`baseUrl` loader + `specResolvesTo`) — kept **deliberately separate from `edges.js`** so recall's import resolution and its frozen benchmark are untouched. The resolver chains three hops: def → barrel alias (a rename, or the file's `default`) → consumer files that **actually `import {alias}` from that barrel** (path-alias-scoped, so an unrelated same-named symbol is **never** miscredited) → tree-sitter-confirmed call sites, each tagged with the alias it travelled under (`caller.alias`). Adds callers only (over-count safe, §7.2); JS/TS defs only (Python `from x import y as z` barrels are a noted single-hop gap). **#1 — the TS gate that gives 5b teeth:** a committed fixture `poc/fixtures/ts-barrel` (real barrel + `@ui` alias + a renamed default export + a renamed named export + a name-reachable sanity symbol + an unrelated-`Panel` decoy) with a hand-audited `poc/datasets/impact-ts.mjs`. `poc/impact-bench.mjs` gains an **ISOLATION-accuracy** check — `(refCount===0) === label.isolated` — alongside a sharpened **SAFETY** invariant (never a *silent* isolation: `refCount>0 || hedged`). Grounded **red before the fix**: the `barrel-default-alias` label read a false isolation (exit 1) while SAFETY stayed `ok` (hedged); **green after** (refCount 0→2, both real callers named, decoy excluded). 6 added `node --test` tests (`test/impact-alias.test.js`: renamed-default + renamed-named resolution, alias attribution, **scoped exclusion** of the decoy and of a same-named symbol imported from elsewhere, the hedge that surfaces the rename, and unit coverage of `specResolvesTo`/`loadTsPaths`). Mutation-checked: dropping the `specResolvesTo` scoping miscredits the decoy → the scoped-attribution test fails, proving the path-alias resolution is load-bearing. **Recall bench byte-identical (aurora 0.552 / gitdone 0.425); aurora/mcprune impact gates still 100% recall, 0 false-isolations** — 5b is impact-only.
- **Slice 5a — impact bench gate + decorator confirmation (PRD §11.3):** the impact view now has its own **end-to-end quality gate**, the impact analogue of the recall bench. `poc/impact-bench.mjs` (`npm run bench:impact`) indexes a stable repo through the real `LiteCtx`, runs hand-audited symbols through `impact()`, and scores the §7.2 **pair**: **SAFETY** (a used symbol must never read isolated — `refCount > 0`; target **zero** false-isolations) and **QUALITY** (confirmed-caller-FILE recall); over-count/precision is deliberately *not* gated. Two audited label sets — `impact-aurora` (Py) + `impact-mcprune` (JS, archived) — at **100% confirmed-caller recall, 0 false-isolations**. The gate paid for itself on first run: (1) it drove a **tool fix** — a bare `@decorator` application (e.g. `@handle_errors`, not a `call` node) is now a **confirmed caller**, not merely a mention floor (`langdef.decoratorTypes` + the `chunker.callSitesOf` decorator branch, which skips the `@x()` call form to avoid double-counting); and (2) it **caught an over-inclusive label** of mine (a `@handle_errors` *inside* `handle_errors`'s own def — a self-application, correctly excluded like recursion). +1 regression test (bare decorator is confirmed, not just mentioned) and a mutation check (disabling decorator confirmation kills both the test and the gate metric while SAFETY holds — proving the mention floor is independent). Recall bench unchanged.
- **Slice 5a — the impact view (`impact(symbol)`, §7):** the LSP-replacement bet, shipped and tested. `ctx.impact(symbol)` answers *"if I change this, what's the blast radius and how risky?"* — **computed on demand, never persisted** (§7.1): **callees** by a tree-sitter walk of the symbol's body, **callers** by an `rg -w` sweep confirmed back through tree-sitter (carrying the enclosing caller symbol), plus **complexity** (cyclomatic-ish branch count) and a **risk bucket**. No LSP, ever (§7) — the `type='call'` edge row stays *reserved* (on-demand matches §7.1's query-time mechanisms and avoids persisting a noisy, fast-moving call graph). Risk calibration is **borrowed from aurora's `lsp_tool`** (carry the numbers, not the LSP): `risk = bucket(max(confirmed, mentions))` at thresholds **≤2 low · 3–10 medium · 11+ high**. The view is built around the **§7.2 asymmetry** — over-count is safe (over-cautious), under-count is dangerous (a false "isolated → safe" breaks hidden consumers): `refCount` takes the **looser** of the two signals (resolution is **by name only** — no receiver typing, the LSP we don't have — so a common method name reads cautiously high, by design), and **"isolated / low-risk" is never a silent verdict** — an unconfirmed mention is *counted, not dropped* ("unresolved ≠ absent"), an exported/public name is hedged for invisible external consumers, and a zero-ref symbol is always a *hedged review candidate*. New `src/impact.js`; `langdef` gains `callTypes`/`branchTypes`; `chunker` gains `analyzeBody` (callees + complexity) and `callSitesOf` (the ts-confirm step); `store` gains `symbolDefs`/`allSymbolNames`; new CLI `impact <symbol>`. 9 added `node --test` tests (caller/callee resolution with enclosing symbols, the `max()` over-count rule, complexity, the aurora thresholds, every §7.2 hedge path). **Validated on aurora** (497 py): hubs bucket `high` with correct fan-in — `SQLiteStore` 235 refs/109 callers/complexity 107, `BaseLevelActivation` 47/36, `main` 132 refs/105 callees — at ~0.1–0.9s/symbol; recall bench **byte-identical** (aurora 0.552 / gitdone 0.425), since `calls` don't touch recall (Step-0 POC).
  - **Deferred to slice 5b (§7.2, gated on a TS bench fixture — POC-first):** the **alias / barrel** re-export anti-false-isolation mitigations. v1 has **zero TS** in the bench, so building those blind is forbidden; the export-root, reflection (unconfirmed-mention) and public-name hedges plus the universal *unresolved ≠ absent* net ship now and cover the residual. Recall makes no isolation claim and carries none of this risk — impact is where "isolated → safe" is load-bearing.
- **Slice 4 — git activity metadata (`gitsig`, §4.1):** every recall `Hit` now carries `git: { commits, lastCommit } | null` — file-level commit count + most-recent-commit unix time, collected in a **single `git log` pass** at index time (scoped by the index pathspecs), stored in a `git_sig` table, and attached to hits on recall. **Grounding, never scored** — the Step-0 POC rejected git as a ranking prior (it gives *edit* frequency, not *access* frequency), so the bench is byte-identical (aurora 0.552 / gitdone 0.425) and the metadata is displayed for the caller to weigh. No per-block blame (file granularity only — that and base-level activation are the access-log tier). `git: null` is the honest signal for *no commit history* — a non-git tree (graceful: `git log` failure → empty) or a tracked-but-uncommitted file alike. 5 added `node --test` tests (accurate counts vs a real repo, ordering-unaffected, the `null` contract, non-git fallback, **incremental refresh on a new commit**). Adversarially validated: counts cross-checked against raw `git log` on **two** repos (aurora + gitdone, exact match incl. a 68-commit file), the no-reorder claim *proven* (ranking byte-identical with vs. without `git_sig` populated), and incremental refresh confirmed (1→2→3 commits across re-indexes).
- **Slice 4 — import edges + spreading recall (the next ranking win, §4/§11.2):** `recall` now ranks by **BM25 + 1-hop import-spreading** — the two zero-ML v1 signals. A new `edges` module resolves import specifiers — extracted in the **same tree-sitter parse** as the slice-2 chunks (no double parse; Python `import`/`from` absolute+relative, ES `import`, CJS `require()`) — to **intra-repo** target files only (a miss → no edge; recall makes no isolation claim, so over/under-count are both tolerable for ranking). New directed `edges(type, src_path, dst_path)` table (`type` reserved for `calls`, slice 5), incrementally refreshed per-importer and dropped from both ends on delete. **Spreading is an additive boost** `own + w·spread` (best-neighbour normalised BM25), **w=0.3** — chosen over the convex `(1−w)·own + w·spread` form after the convex "tax" was diagnosed as the cause of two named regression modes (*collateral dilution*: a strong hit with mediocre neighbours out-risen by better-connected peers; *weak-neighbour demotion*: a correct answer whose imports point to low-relevance files, leapfrogged by well-connected distractors). **Validated on FOUR repos** (added `poc/datasets/multis.mjs`, a 3rd independent CJS repo): additive@0.3 is the **only** setting positive on every repo — aurora 0.525→0.552 (+0.027), gitdone 0.415→0.425 (+0.010), aurora-mixed 0.545→0.553 (+0.008), multis 0.443→0.457 (+0.014) — with the fewest regressions (multis 2→**0**, aurora/mixed 3→2). The four-repo sweep makes the **overfitting cliff** explicit: additive@0.7 scores best on aurora alone (+0.044) yet drives multis **below baseline** (−0.024); the two non-tuning repos (gitdone, multis) both peak low. 6 added `node --test` tests (per-language extraction/resolution, intra-repo-only, incremental refresh/drop, the spreading value-behaviour, a `resolveImports` unit); a mutation check (disabling resolution) fails 5/6, confirming the tests have teeth.
  - **Limit — diminishing returns reached for graph-only recall (§4):** the four-repo weight sweep is the ceiling evidence. Fixing the fusion (convex→additive) recovered ~0.008–0.014 and erased regressions, but past additive@0.3 every knob is a *seesaw* (aurora gains trade directly against multis/gitdone losses), and one regression mode is **irreducible**: a genuinely poorly-connected true answer (gitdone `classifier`) is demoted by *any* graph prior under *every* fusion/weight — it is the intrinsic cost of trusting the graph, not a tunable. **Conclusion: 1-hop import-spreading is at its robust optimum.** Further recall gains do not come from graph tuning (more hops dilute; call edges don't help recall, Step-0 POC); they come from the **deferred tiers** — embeddings/semantic (the dual≈85%→tri≈95% step) and access-log base-level activation. Those are separate tiers, not more squeezing of this signal.
- **Slice 3 — kind-scoped recall (the code-over-md fix, §5):** `recall` is now scoped by memory `kind`, and **kinds never share a ranking** — each kind is FTS-gated and BM25-ranked only against its own kind, in a separate query, so high-volume prose can never bury code. Three modes: a single `kind:"code"` → flat `Hit[]` (default `n=10`); multiple `kind:["code","doc"]` or omitted → grouped `{ code, doc }` per kind (default `n=5` each, the safe CLI/agent default); `n` caps per kind, raise to dig deeper. New `KINDS` export is the canonical vocabulary. **This replaces AURORA's per-kind hybrid *weights*** — those need ≥2 signals to be principled and degenerate to a forbidden md-penalty constant under BM25 alone; the structural fix needs no weights, no calibration, and can't drift with a repo's doc/code ratio (AURORA's ~26k lines of md overpowered code). Also lands the **code-aware FTS body** (`tokenize.indexBody`: identifier-split camelCase supplement + symbol names folded in; body-text construction moved out of `store` per seam rule 1). 6 added `node --test` tests pin the three modes, the per-kind `n` depth, and the core invariant (a `kind:"code"` result can never contain a doc). New `poc/datasets/aurora-mixed.mjs` gate: indexing aurora's 497 `.py` **with** its 196 `.md` docs and recalling `kind:"code"` **holds the py-only baseline** (MRR 0.525 → 0.545) where a shared ranking dropped it to 0.480 with 12/22 queries prose-buried. The single-language benches stay within noise of the slice-2 baseline (aurora 0.523→0.525; gitdone 0.416→0.415).
- **`litectx.context.md` — adopter contract** (LIBRARY_CONVENTIONS §3): the complete integration reference — every `LiteCtxConfig` option, the full public API (`index`/`recall`/`size`/`close` + `Store`/tokenizer exports), the `nodes` substrate, the "what's NOT in litectx and why" refusals, gotchas, and constraints. Grounded in what's **actually shipped** (slices 0–2) with the roadmap surface (`impact`, activation, edges, embeddings) explicitly marked 🚧. Ships in the tarball (closes the prior `files[]` whitelist gap — 20 → 21 files).
- **Slice 2 — tree-sitter symbol chunking (dual-grain):** code files split into function/method/class chunks (`langdef` registry + `chunker`, tree-sitter WASM) and markdown into heading sections, persisted to a new `nodes` table with line ranges. **Dual-grain, not a replacement** — the POC showed pure chunk-BM25 *regressed* the file-target gate (aurora MRR 0.523→0.434; every pooling lost), so the file-level FTS index stays the recall gate (bench holds **exactly**: aurora 0.523/64%, gitdone 0.416/45%) and the symbol chunks land alongside as the substrate slices 4–5 ride on. Binding: `web-tree-sitter` pinned `0.22.6` with the 3 grammars **vendored** under `src/grammars/` (~3.4 MB, Unlicense) — native tree-sitter was ~3× slower for this walk-heavy workload, identical output. `index()` is now **async**. +1 prod dep (`web-tree-sitter`, 292 KB). 6 added `node --test` integration tests (python/md chunking, fallbacks, `nodes` population, incremental replace/delete).
- **Slice 1 — incremental indexing + hardened schema:** `index()` is now incremental and git-aware — it re-reads only files whose content changed (fast skip on `(mtime, size)`, `content_hash` as the arbiter via a new `file_index` table) and drops files that disappeared; returns `{ files, added, updated, removed, unchanged }`. `index({ force })` rebuilds; `index({ paths })` scopes a pass without deleting outside it. `kind`/`format` are first-class columns on every row (format routed by extension: ts/js/py/md); recall hits carry both. CLI `index` reports the change breakdown and takes `--force`. 8 added `node --test` integration tests (incremental, deletion, size-guard, force, kind/format). Recall path unchanged — bench holds the slice-0 baseline exactly on both repos.
- **Slice 0 — walking skeleton:** `src/` library (`LiteCtx` index/recall, FTS5 `Store`, extension-routed git-aware indexer, code-aware tokenizer) + thin CLI `bin/litectx.js`. File-granularity, plain BM25. Pure ESM + JSDoc→`.d.ts` (typecheck clean); one prod dep (`better-sqlite3`); 6 `node --test` integration tests.
- Integration gate `poc/bench-lib.mjs` (`npm run bench`) — runs the real library on both repos so lib and gate can't drift. Slice-0 baseline: aurora MRR 0.523 / gitdone MRR 0.416.
- POC gate harness (`poc/`, throwaway) — dataset-driven recall benchmark over two repos (aurora Py / gitdone JS), four ablation rankers, MRR/P@k reporting. Results in `poc/RESULTS.md`.
- `CLAUDE.md` build doctrine pointing at `.claude/memory/{AGENT_RULES,LIBRARY_CONVENTIONS}.md`.

### Decided
- **Slice-4 Step-0 POC reshaped the remaining slices** (PRD §4/§11.2/§14 #1, `poc/RESULTS.md`). Two throwaway harnesses (`poc/activation-poc.mjs`, `poc/spreading-poc.mjs`), run before building, settled what earns ranking weight:
  - **Base-level (git-seeded) activation does NOT earn v1 ranking weight — not even with decay+churn.** The "missing half" (type-decay + churn) failed to rescue it; it made gitdone *worse* (churn penalizes *stale* high-churn files, but the failure mode is *recently*-churned ones). Root cause: base-level needs a real **access log**, which v1 lacks — git gives *edit* frequency, not *access* frequency. **Deferred to the access-log tier** (litectx's long-running-memory differentiator; `activations` table schema-reserved). It re-derives aurora's own structure (git seeds activation + is displayed raw; the scored term rides a real access log).
  - **Git → passive activity metadata** (commit count + last-modified, file-level `git log`, no per-block blame) shown alongside hits as grounding, **not a scored term**.
  - **Spreading is the v1 ranking win** (+0.028 aurora / +0.021 gitdone, holds on both) — **promoted to the next ranking slice**, and it rides **import** edges. **Call edges do not help recall** (repo-dependent: great aurora, −gitdone) under a noisy proxy — they keep their job in the **impact** view, not recall (re-test calls-in-recall only with the precise extractor).
  - **v1 default ranking = BM25 + spreading(imports).** Semantic = embeddings tier (opt-in; semantic and embeddings are the same thing). Context-boost folds into BM25 (symbol names already indexed in slice 3).
- **Impact-view safety contract + LSP/ripgrep carve-out** (PRD §7, governing): litectx replaces the *questions* you'd ask an LSP (calling / called-by / imports-connectivity / refs→risk / complexity / dead-code), not the LSP — `get_definition`/`hover`/`lint`/precise-binding are out. Detection (tree-sitter) is ~99%; resolution is the gap and is biased to **over-count by design**. The governing invariant: **over-counting connectivity is safe (errs cautious), under-counting is dangerous** (a false "isolated" breaks hidden consumers) — so litectx may overstate connectivity but never understates it silently, and "isolated / unused / low-risk" only ships as a hedged review candidate. Anti-false-isolation mitigations sorted by danger×incidence×testability (gate repos exercise only reflection): entry/export roots + reflection flag + string-literal mention check = build now; barrel transitivity deferred; tsconfig path-aliases specced but gated on adding a TS fixture (POC-first). Universal net: unresolved refs are recorded `unresolved`, never `absent`.
- **Build methodology** (PRD §11.1): walking skeleton + vertical slices, integrated as they land; the multi-repo harness is the always-green integration gate; aurora is a second opinion, not an oracle.
- **Packaging** (PRD §14 #5): core library + in-repo CLI; MCP and graph-views are separate downstream consumers.

### Next
- **Slice 5 is complete** (5a impact view + bench gate; 5b barrel/alias false-isolation + the TS gate), the **composing-scenario test** pins recall + impact sharing one graph, and the foundation is now **hardened**: CI exists (`ci.yml`/`publish.yml`) and both view gates are asserted (recall MRR floor; impact §7.2 exit codes). The recall + impact views over one graph are the v1 surface, now CI-gated. Candidate next steps (none yet sequenced): expanding the audited impact label sets; or opening the **post-v1 tiers** (opt-in embeddings; the access-log base-level activation differentiator). Multi-hop barrel transitivity and Python re-export (`from x import y as z`) barrels remain noted single-hop gaps in 5b.

## [0.0.1] — 2026-06-04

### Added
- Initial placeholder release to reserve the `litectx` name on npm.
