# litectx + Claude Code integration (optional)

Two **Claude-Code-specific** hooks, plus a note on registering the **generic** MCP server. All
opt-in — nothing in the library depends on any of this.

- `pre-edit-impact.mjs` — **Claude-only** `PreToolUse` hook (`Edit`, `MultiEdit`, `Write`). On an edit, it finds the
  symbol enclosing the first line of each `old_string`, plus every other symbol the edit changes or removes (the edits
  are applied in memory, in order), using litectx's own chunker on the file as it is now (an edit in a constructor
  reports the class; an edit in a local arrow helper reports the helper and what encloses it) (for `Write` over an existing file: the symbols the new content changes or
  removes). It shows up to 3; symbols past its sweep cap are named as not checked, and a checked one ranked past the 3 is named when it has a reference or a mention, or sits on the first line of an `old_string`; if `impact()` itself fails, e.g. no `rg`, it says the check failed and why. It surfaces litectx `impact()` (callers, reference count, low/med/high risk
  bucket) as `additionalContext`. LSP-free. It only adds a warning: it never blocks the edit and leaves your
  permission prompts as they are. Claude reads the warning with the edit's result, so after the edit has run, not before it. Emits Claude Code's
  `hookSpecificOutput` shape, so it is specific to Claude Code.
- `warm-index.sh` — **Claude-only** `SessionStart` hook. Incrementally re-indexes the current repo
  so `recall` is fresh without a manual `index`. Silent, non-fatal.

The **MCP server is not Claude-specific** — `bin/litectx-mcp.js` is a generic stdio JSON-RPC MCP
server that works with any MCP client (Claude Code, Cursor, etc.). It is documented here only
because registering it is how you'd use litectx tools from Claude Code.

## Easy path: `litectx setup`

`litectx setup` does everything below in one step: registers the MCP server (user scope, through
the `claude` CLI), and adds the `SessionStart` and `PreToolUse` (`Edit|MultiEdit|Write`) hooks to `~/.claude/settings.json`
(a `.bak-<timestamp>` copy is written first; other settings are untouched; running it again changes
nothing, and a moved install is updated in place). `litectx setup --remove` takes litectx's entries out
again; `litectx status` shows what is wired. Run from a git checkout, `setup` will not point Claude at your working tree: it offers to use the installed `litectx` found on PATH (or refuses and says to `npm i -g litectx`); pass `--dev` to wire the checkout on purpose. `--remove` works from anywhere. The manual steps below are the alternative.

## MCP server (any MCP client)

Register globally so it auto-scopes to whatever repo you're in (the server defaults `--root` to the
client's cwd):

```sh
claude mcp add --scope user litectx -- node /ABS/PATH/litectx/bin/litectx-mcp.js
# add --embeddings after the bin to enable paraphrase recall for facts/episodes (slower cold start)
```

Tools exposed: `index`, `recall`, `get`, `recent`, `promotions`, `impact`, `remember`, `forget`.
See each tool's `description` in `tools/list` for the contract.

## Hooks (Claude Code)

Point `~/.claude/settings.json` at your checkout (absolute paths required):

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Edit|MultiEdit|Write", "hooks": [
        { "type": "command", "command": "node /ABS/PATH/litectx/integrations/claude/pre-edit-impact.mjs" }
      ] }
    ],
    "SessionStart": [
      { "matcher": "", "hooks": [
        { "type": "command", "command": "/ABS/PATH/litectx/integrations/claude/warm-index.sh" }
      ] }
    ]
  }
}
```

`chmod +x` the two scripts once.

## Indexing: CLI vs MCP vs hook

Same on-disk index (`<repo>/.litectx/index.db`) whichever you use:

- **`warm-index.sh` (SessionStart)** — keeps the current repo fresh automatically; the zero-effort path.
- **CLI `litectx index`** — best for the first build of a new repo, or a manual `--force` rebuild.
- **MCP `index` tool** — index from inside an agent session (e.g. right after a batch of edits).
