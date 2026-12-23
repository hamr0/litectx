#!/usr/bin/env node
// Thin CLI over the library — the in-repo consumption surface (PRD §14 #5).
// `index` builds (incrementally re-indexes) the index; `recall` queries it.
//
//   Embeddings (meaning re-rank) are ON by default; pass --no-embeddings for the BM25-only base.
//   litectx index [root] [--force] [--no-embeddings]
//   litectx recall <query...> [--root <dir>] [--kind <code|doc|fact|episode>] [-n <n>] [--no-embeddings] [--no-log]
//   litectx get <id> [--lines <A-B>] [--root <dir>] [--no-log]
//     --lines fetches ONE chunk (the symbol a recall hit pointed at, docstring included) instead of
//     the whole file. Copy A-B verbatim from what `recall` printed (`→ keywords:65-72`).
//   litectx recent [--root <dir>] [--since <days>] [-n <n>]
//   litectx promotions [--root <dir>] [--threshold <n>]   # episodes to consider distilling into facts
//   litectx impact <symbol> [--file <path>] [--root <dir>]
//   litectx remember <id> [text...] [--kind <fact|episode|doc>] [--by <human|agent>] [--root <dir>] [--no-embeddings]
//   litectx forget <id> [--root <dir>]   |   litectx forget --kind <k> / --by <b>  (bulk)
//   litectx                                  # on a terminal: a menu over everything below
//   litectx start [path] [--port <n>] [--embeddings] [--no-open]   # search page in the background (+ opens the browser)
//   litectx stop
//   litectx restart [same flags as start]          # stop every page, then start one
//   litectx update                                 # the only command that checks npm, and only when you run it: asks npm for the newest version
//   litectx setup [--remove] [--dev]               # wire litectx into Claude Code (MCP server + two hooks); a git checkout needs --dev
//   litectx status [path]
//   litectx ui [path] [--port <n>] [--embeddings]   # localhost search page (127.0.0.1:4747); embeddings OFF unless --embeddings

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LiteCtx, KINDS } from "../src/index.js";
import { pkgDir, resolveFolder } from "../src/cli/paths.js";

/** @param {string[]} argv */
function parse(argv) {
  const [cmd, ...rest] = argv;
  /** @type {{root: string, n: number|undefined, since: number|undefined, threshold: number|undefined, kind: string|undefined, by: string|undefined, lines: string|undefined, file: string|undefined, force: boolean, remove: boolean, dev: boolean, noOpen: boolean, embeddings: boolean, embeddingsFlag: boolean, port: number|undefined, log: boolean, words: string[]}} */
  const opts = { root: process.cwd(), n: undefined, since: undefined, threshold: undefined, kind: undefined, by: undefined, lines: undefined, file: undefined, force: false, remove: false, dev: false, noOpen: false, embeddings: true, embeddingsFlag: false, port: undefined, log: true, words: [] };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--root") opts.root = rest[++i];
    else if (rest[i] === "--lines") opts.lines = rest[++i];
    else if (rest[i] === "--file") opts.file = rest[++i];
    else if (rest[i] === "-n" || rest[i] === "--limit") opts.n = Number(rest[++i]);
    else if (rest[i] === "--since") opts.since = Number(rest[++i]);
    else if (rest[i] === "--threshold") opts.threshold = Number(rest[++i]);
    else if (rest[i] === "--kind") opts.kind = rest[++i];
    else if (rest[i] === "--by") opts.by = rest[++i];
    else if (rest[i] === "--force") opts.force = true;
    else if (rest[i] === "--remove") opts.remove = true;
    else if (rest[i] === "--dev") opts.dev = true;
    else if (rest[i] === "--no-open") opts.noOpen = true;
    else if (rest[i] === "--embeddings") opts.embeddings = opts.embeddingsFlag = true; // default; kept for back-compat (`ui` is the exception: off unless this flag)
    else if (rest[i] === "--port") opts.port = Number(rest[++i]);
    else if (rest[i] === "--no-embeddings") opts.embeddings = false;
    else if (rest[i] === "--no-log") opts.log = false;
    else opts.words.push(rest[i]);
  }
  return { cmd, opts };
}

async function main() {
  const { cmd, opts } = parse(process.argv.slice(2));

  if (!cmd && process.stdin.isTTY && process.stdout.isTTY) {
    const { menu } = await import("../src/cli/menu.js");
    const code = await menu({ index: (p) => runIndex(p, opts.embeddings, false) });
    if (code) process.exit(code);
    return;
  }
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") help();

  if (cmd === "start" || cmd === "stop" || cmd === "restart") {
    if (cmd !== "stop" && opts.port !== undefined && !(Number.isInteger(opts.port) && opts.port >= 0 && opts.port <= 65535)) fail("--port takes a port number (0-65535)");
    if (cmd !== "start") {
      const { stopUi } = await import("../src/cli/launcher.js");
      const r = await stopUi();
      for (const l of r.lines) console.log(l);
      if (!r.ok) process.exit(1); // a page that would not stop is not started over
    }
    if (cmd === "stop") return;
    const { startUi, liveMessage } = await import("../src/cli/launcher.js");
    const { cyan, yellow } = await import("../src/cli/style.js");
    const { moreNote, openingLine } = await import("../src/cli/status.js");
    const path = opts.words[0] ? resolve(opts.words[0]) : undefined;
    // on a terminal, name the folder before the wait; on stderr so stdout stays exactly as scripts parse it today
    if (process.stderr.isTTY) console.error((await import("../src/cli/style.js")).dim(openingLine(path)));
    const r = await startUi({ path, port: opts.port, embeddings: opts.embeddingsFlag, open: !opts.noOpen });
    if (r.started) console.log(`litectx ui started: ${cyan(r.url)}  (log: ${r.log}; stop with \`litectx stop\`)`);
    else {
      for (const p of r.live) console.log(liveMessage(p));
      if (path && r.live[0].source?.path !== path) console.log(yellow(`to search ${path}, run litectx stop first`));
      if (r.live.length > 1) console.log(moreNote(r.live.length - 1).trim());
    }
    return;
  }

  if (cmd === "update") {
    const { updateCmd } = await import("../src/cli/update.js");
    const tty = !!(process.stdin.isTTY && process.stdout.isTTY);
    const rl = tty ? (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout }) : null;
    const code = await updateCmd({ ask: rl ? (q) => rl.question(q) : null });
    rl?.close();
    if (code) process.exit(code);
    return;
  }

  if (cmd === "setup") {
    const { runSetup } = await import("../src/cli/setup.js");
    const tty = !!(process.stdin.isTTY && process.stdout.isTTY);
    const rl = tty ? (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout }) : null;
    const r = await runSetup({ remove: opts.remove, dev: opts.dev }, rl ? (q) => rl.question(q) : null);
    rl?.close();
    for (const l of r.lines) console.log(l);
    if (!r.ok) process.exit(1);
    return;
  }

  if (cmd === "status") {
    const { statusLines } = await import("../src/cli/status.js");
    for (const l of await statusLines(opts.words[0])) console.log(l);
    return;
  }

  if (cmd === "ui") {
    if (opts.port !== undefined && !(Number.isInteger(opts.port) && opts.port >= 0 && opts.port <= 65535)) fail("--port takes a port number (0-65535)");
    // Loaded here so the other commands never pay for the server. Embeddings are OFF for the UI unless
    // --embeddings is passed (the CLI's "default on" does not apply: first build is slow).
    const { liveUis, liveMessage, registerPage, acquireStartLock } = await import("../src/cli/launcher.js");
    // the live-check → listen → register sequence runs under the start lock, so two starters cannot both pass the check
    const release = await acquireStartLock();
    let ui;
    try {
      const live = await liveUis();
      if (live.length) {
        for (const p of live) console.error(liveMessage(p));
        release();
        process.exit(1);
      }
      // belt and braces: if the lock was taken from us (a stale-takeover race), do not start a second page
      if (!release.owned()) die("another litectx start is in progress; try again");
      const { createUi } = await import("../src/ui/server.js");
      // no --port: prefer 4747, move to the next free port if it is taken; an explicit --port is never changed
      const port = opts.port ?? (await (await import("../src/cli/launcher.js")).pickPort()).port;
      ui = await createUi({ port, path: opts.words[0], embeddings: opts.embeddingsFlag });
      registerPage({ url: ui.url, path: opts.words[0] ? resolve(opts.words[0]) : null });
    } finally {
      release();
    }
    console.error(`litectx ui: ${ui.url}\n  ${ui.describe()}\n  Ctrl+C to stop`);
    // keep serving; the open server handle holds the process alive
    process.on("SIGINT", () => void ui.close().then(() => process.exit(0)));
    process.on("SIGTERM", () => void ui.close().then(() => process.exit(0)));
    return;
  }

  if (cmd === "index") {
    const interactive = !!(process.stdin.isTTY && process.stdout.isTTY);
    let root = opts.words[0] ?? opts.root;
    if (interactive && opts.words[0] === undefined && !process.argv.includes("--root")) {
      const { createInterface } = await import("node:readline/promises");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const { askFolder } = await import("../src/cli/menu.js");
      const a = await askFolder(rl);
      rl.close();
      if (a === null) process.exit(1);
      root = a;
    }
    await runIndex(root, opts.embeddings, opts.force, interactive);
    return;
  }

  if (cmd === "recall") {
    const query = opts.words.join(" ");
    if (!query) fail("recall needs a query");
    const ctx = new LiteCtx({ root: opts.root, embeddings: opts.embeddings });
    if (ctx.size() === 0) console.error("warning: index is empty — run `litectx index` first");
    /** @param {import("../src/store.js").Hit} h */
    const line = (h) => console.log(`${h.score.toFixed(2)}\t${h.kind}/${h.format}\t${h.path}${fmtChunk(h.chunk)}${fmtGit(h.git)}${fmtMem(h)}`);
    if (opts.kind) {
      // one kind → flat ranked list
      (await ctx.recall(query, { kind: opts.kind, n: opts.n, log: opts.log })).forEach(line);
    } else {
      // no kind → grouped over all kinds (top-n each), so prose never buries code
      const grouped = await ctx.recall(query, { n: opts.n, log: opts.log });
      for (const k of KINDS) {
        if (!grouped[k]?.length) continue;
        console.log(`# ${k}`);
        grouped[k].forEach(line);
      }
    }
    ctx.close();
    return;
  }

  if (cmd === "get") {
    const id = opts.words[0];
    if (!id) fail("get needs an id (a written-memory id or an indexed file path)");
    // --lines A-B fetches ONE chunk instead of the whole file. 1-BASED — copy the range exactly as
    // `litectx recall` prints it (`→ keywords:65-72`), which is 1-based for humans. The library API is
    // 0-based (it exchanges raw ChunkRefs), so convert here rather than make the CLI contradict itself.
    let range;
    if (opts.lines !== undefined) {
      const m = /^([1-9]\d*)-([1-9]\d*)$/.exec(opts.lines); // 1-based: a start of 0 is a caller error,
      // not a silent -1 that then misses with a misleading "no chunk" (it reads as a bad range, sending
      // you hunting for the wrong problem). Reject it here, where the message can say why.
      if (!m) fail("--lines takes START-END, 1-based inclusive, exactly as `litectx recall` prints it (e.g. --lines 65-72)");
      range = { startLine: Number(m?.[1]) - 1, endLine: Number(m?.[2]) - 1 };
    }
    const ctx = new LiteCtx({ root: opts.root });
    const item = ctx.get(id, { log: opts.log, ...range }); // StalePointerError propagates: its message is the fix
    ctx.close();
    if (!item) {
      // A miss here means the range is not a chunk boundary — almost always a range that was typed or
      // computed rather than copied. Say so: the bare "no chunk at 7-10" is a dead end, and the MCP
      // surface already tells its caller where the numbers come from. Never widen to the whole file.
      if (range) die(`no chunk at ${opts.lines} in '${id}' — copy the range exactly as \`litectx recall\` printed it (\`→ symbol:6-10\`); it is a chunk boundary (or, for markdown, an exact run of adjacent sections), not any span of lines`);
      die(`'${id}' is not in the index`);
    }
    // metadata to stderr, body to stdout — so `litectx get <id>` pipes clean text
    console.error(`${item.kind}/${item.format}\t${item.source}${item.provenance ? `/${item.provenance}` : ""}\t${item.id}`);
    if (item.text == null) {
      console.error("litectx: indexed but missing from disk (stale until the next `litectx index`)");
      process.exit(1);
    }
    process.stdout.write(item.text.endsWith("\n") ? item.text : `${item.text}\n`);
    return;
  }

  if (cmd === "remember") {
    const id = opts.words[0];
    if (!id) fail("remember needs an id (namespace it, e.g. fact:auth-uses-jwt)");
    // body = the remaining args, or stdin when piped (`git log -1 | litectx remember ep:release`)
    let text = opts.words.slice(1).join(" ");
    if (!text) {
      if (process.stdin.isTTY) fail("remember needs text (as arguments or piped on stdin)");
      text = readFileSync(0, "utf8").trim();
      if (!text) fail("remember: stdin was empty");
    }
    const ctx = new LiteCtx({ root: opts.root, embeddings: opts.embeddings });
    await ctx.remember(id, text, { kind: opts.kind, by: opts.by });
    ctx.close();
    console.error(`remembered ${opts.kind ?? "fact"} '${id}' (${text.length} chars, by ${opts.by ?? "agent"})`);
    return;
  }

  if (cmd === "forget") {
    const id = opts.words[0];
    if (!id && !opts.kind && !opts.by) fail("forget needs an id, or --kind/--by for bulk invalidation");
    const ctx = new LiteCtx({ root: opts.root });
    const removed = id ? ctx.forget(id) : ctx.forget({ kind: opts.kind, by: opts.by });
    ctx.close();
    console.error(`forgot ${removed} item${removed === 1 ? "" : "s"}`);
    if (removed === 0) process.exit(1); // nothing matched — same contract as `get` on an unknown id
    return;
  }

  if (cmd === "recent") {
    const ctx = new LiteCtx({ root: opts.root });
    const rows = ctx.recentActivity({ days: opts.since, limit: opts.n });
    ctx.close();
    if (!rows.length) {
      console.error("litectx: no recent activity — chunk-edits are recorded on incremental `index` passes (not the first/forced build), within the window");
      return;
    }
    // age \t edits \t kind \t path \t › symbol  — recency-ordered "what was I working on"
    for (const r of rows) console.log(`${relAge(r.lastEditedAt / 1000)}\t${r.edits}×\t${r.kind}\t${r.id}${r.symbol ? `\t› ${r.symbol}` : ""}`);
    return;
  }

  if (cmd === "promotions") {
    const ctx = new LiteCtx({ root: opts.root });
    const rows = opts.threshold ? ctx.promotionCandidates(opts.threshold) : ctx.promotionCandidates();
    ctx.close();
    if (!rows.length) {
      console.error("litectx: no promotion candidates — agent episodes with distinct recall→fetch cycles past the threshold (default 10) within the last 30 days; distil hot ones into facts");
      return;
    }
    // hits \t episode-id — the agent reads each (get <id>) and distils a fact via remember
    for (const r of rows) console.log(`${r.hits}\t${r.path}`);
    return;
  }

  if (cmd === "impact") {
    const symbol = opts.words[0];
    if (!symbol) fail("impact needs a symbol name");
    const ctx = new LiteCtx({ root: opts.root });
    if (ctx.size() === 0) console.error("warning: index is empty — run `litectx index` first");
    const r = await ctx.impact(symbol, { file: opts.file });
    ctx.close();
    if (!r) {
      console.error(`litectx: '${symbol}' is not defined${opts.file ? ` in ${opts.file}` : ""} in the index`);
      process.exit(1);
    }
    console.log(`${r.symbol}\trisk:${r.risk}\trefs:${r.refCount} (confirmed ${r.confirmed} / code ${r.codeMentions} / mentions ${r.mentions})\tcomplexity:${r.complexity}`);
    for (const d of r.defs) console.log(`  def\t${d.path}:${d.startLine + 1}`);
    if (r.callees.length) console.log(`  calls\t${r.callees.join(", ")}`);
    for (const f of r.importedBy.slice(0, opts.n ?? 15)) console.log(`  imported-by\t${f}`);
    if (r.importedBy.length > (opts.n ?? 15)) console.log(`  …\t${r.importedBy.length - (opts.n ?? 15)} more importers`);
    for (const c of r.callers.slice(0, opts.n ?? 15)) console.log(`  called-by\t${c.path}:${c.line + 1}${c.symbol ? `\t(${c.symbol})` : ""}`);
    if (r.callers.length > (opts.n ?? 15)) console.log(`  …\t${r.callers.length - (opts.n ?? 15)} more callers`);
    for (const h of r.hedges) console.log(`  ⚠ ${h}`);
    return;
  }

  fail(`unknown command: ${cmd ?? "(none)"}`);
}

/**
 * Index `root`; on a terminal, finish with how to register the MCP server in any client.
 * @param {string} root @param {boolean} embeddings @param {boolean} force @param {boolean} [hint]
 */
async function runIndex(root, embeddings, force, hint = true) {
  try {
    root = resolveFolder(root);
  } catch (e) {
    const { red } = await import("../src/cli/style.js");
    console.error(red(e instanceof Error ? e.message : String(e)));
    process.exit(1);
  }
  const ctx = new LiteCtx({ root, embeddings });
  const t = Date.now();
  const r = await ctx.index({ force });
  ctx.close();
  console.error(
    `indexed ${r.files} files from ${root} (+${r.added} ~${r.updated} -${r.removed}, ${r.unchanged} unchanged) in ${Date.now() - t}ms`
  );
  for (const k of r.skipped) console.error(`warning: repo '${k.repo}' skipped (git ls-files failed: ${k.error}); its indexed files were kept`);
  if (hint && process.stdout.isTTY) {
    const bin = `${pkgDir()}/bin/litectx-mcp.js`;
    console.log(`\nTo use litectx from any MCP client, register the server:\n  ${JSON.stringify({ mcpServers: { litectx: { command: "node", args: [bin] } } })}\nThe MCP server re-indexes the repo when it starts, so the index stays fresh without Claude.`);
  }
}

// A thrown error is a RUNTIME failure, not a usage error — the argv was fine. Print the message and
// nothing else: `fail` would append the usage block, and the errors that reach here are the ones whose
// message IS the recovery (StalePointerError says how to re-index). Burying that under five lines of
// usage is how a fix scrolls off the screen. Every usage error already exits via `fail` before this.
main().catch((e) => die(e instanceof Error ? e.message : String(e)));

/**
 * Render the hit's chunk pointer (chunk-granular recall, slice 8) — the matching function/section
 * inside the file, 1-based lines for humans. No localization → no column.
 * @param {import("../src/store.js").ChunkRef | null | undefined} c
 */
function fmtChunk(c) {
  if (!c) return "";
  return `\t→ ${c.symbol ?? c.nodeType}:${c.startLine + 1}-${c.endLine + 1}`;
}

/**
 * Render file-level git grounding as a compact trailing column (grounding, never scored — PRD §slice4).
 * No commit history (non-git tree / tracked-but-uncommitted) → `git: null` → no column.
 * @param {import("../src/gitsig.js").GitSig | null | undefined} g
 */
function fmtGit(g) {
  if (!g) return "";
  return `\tgit:${g.commits}c${g.lastCommit ? `/${relAge(g.lastCommit)}` : ""}`;
}

/**
 * Render written-memory grounding (slice 5c) as a trailing column — validation status, recall-use, and
 * episode age. Surfaced for the reader to DECIDE; NEVER scored (ranking stays pure relevance). Absent
 * on indexed files (provenance/use undefined). `use:0` is meaningful — a fresh memory, not a demerit.
 * @param {import("../src/store.js").Hit} h
 */
function fmtMem(h) {
  if (h.provenance == null && h.use == null) return "";
  const parts = [];
  if (h.provenance) parts.push(h.provenance);
  if (h.use != null) parts.push(`use:${h.use}`);
  if (h.occurredAt) parts.push(relAge(h.occurredAt / 1000));
  return parts.length ? `\t${parts.join(" ")}` : "";
}

/** @param {number} sec unix seconds of last commit @returns {string} coarse age (m/h/d) */
function relAge(sec) {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - sec));
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

// A hoisted function (not a `const`) so `help()`/`fail()` can use it even though `main()` is
// invoked above this point in source order — a `const` here would be in its TDZ at that call.
function usage() {
  return (
    "usage: litectx index [root] [--force] [--no-embeddings] | litectx recall <query...> [--kind <k>] [-n <n>] [--no-embeddings] [--no-log] | litectx get <id> [--lines <A-B>] [--no-log] | litectx recent [--since <days>] [-n <n>] | litectx promotions [--threshold <n>] | litectx impact <symbol> [--file <path>] | litectx remember <id> [text...] [--kind <fact|episode|doc>] [--by <human|agent>] [--no-embeddings] | litectx forget <id> | --kind/--by (all take --root <dir>; embeddings ON by default — --no-embeddings for BM25-only)\n" +
    "       litectx            (on a terminal) a menu over the commands below\n" +
    "       litectx start [path] [--port <n>] [--embeddings] [--no-open]   search page in the background; opens the browser (one page at a time)\n" +
    "       litectx stop                                                    stop every running search page\n" +
    "       litectx restart [path] [--port <n>] [--embeddings] [--no-open]  stop every running search page, then start one\n" +
    "       litectx update                                                  check npm for a newer litectx and offer to install it (the only command that checks npm)\n" +
    "       litectx setup [--remove] [--dev]                                wire litectx into Claude Code (MCP server + hooks); from a git checkout needs --dev\n" +
    "       litectx status [path]                                           what is set up, running and indexed (read-only)\n" +
    "       litectx ui [path] [--port <n>] [--embeddings]   localhost search page on 127.0.0.1 (default port 4747); embeddings OFF unless --embeddings\n" +
    "\noutput columns (tab-separated):\n" +
    "  recall  score  kind/format  path  → chunk-symbol:start-end  git:Ncommits/age(m|h|d)   (memory hits also: provenance use:N)\n" +
    "  recent  age(m|h|d)  edits×  kind  path  › symbol"
  );
}

/** `litectx`, `litectx help`, `-h`, `--help` → usage on stdout, exit 0 (not an error). */
function help() {
  console.log(usage());
  process.exit(0);
}

/** A USAGE error: you invoked it wrong, so the usage block is the answer. @param {string} msg */
function fail(msg) {
  console.error(`litectx: ${msg}`);
  console.error(usage());
  process.exit(1);
}

/** A RUNTIME error: the invocation was valid, so the message alone is the answer. @param {string} msg */
function die(msg) {
  console.error(`litectx: ${msg}`);
  process.exit(1);
}
