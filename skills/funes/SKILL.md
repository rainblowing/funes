---
name: funes
description: Read a funes star (a folder of markdown notes with a hybrid text, vector and graph index) through the funes CLI, read-only, with JSON output. Use when asked to recall, search or look up notes in a funes vault, read one page or its indexed snapshot, or check whether a star's index is healthy or stale.
---

# funes: read a star from the shell

funes is a memory index over a vault (a folder of markdown pages with a `star.yaml`). This skill reads it through
the `funes` CLI. It needs no MCP server and no tool schemas. It only reads: it never writes, indexes or deletes.

Requires the `funes` binary (`npm i -g @funes-tech/cli`) and a vault that was indexed once by its owner
(`funes reindex`). Replace `<vault>` with the vault folder path.

## Install

Copy this folder into the harness's skills directory, one command from the funes repository root:

    cp -R skills/funes ~/.claude/skills/funes

Pi Roam and DeepSeek Harness (`dsh`) both read `~/.agents/skills`, so one copy there serves both. For another
harness, use its skills directory. The skill is plain markdown and uses only the `funes` binary.

## Commands

Always pass `--json` (machine-readable stdout) and `--vault <vault>`. Put the query or path last, after `--`, so a
value that starts with `-` stays a value and never becomes a flag.

```
funes recall --json --vault <vault> -- "<query>"
funes recall --k 5 --json --vault <vault> -- "<query>"
funes page --json --vault <vault> -- <vault-relative-path.md>
funes indexed_page --id <id> --json --vault <vault>
funes indexed_page --path <vault-relative-path.md> --json --vault <vault>
funes health --json --vault <vault>
```

- `recall` returns `{contentGeneration, results: [{id, title, path, rank, score, trust}]}`, best first. Take the
  `path` or `id` of a result to read it.
- `page` reads the file on disk: `{path, sha256, frontmatter, body}`.
- `indexed_page` reads the page as last indexed (title, body, trust, metadata), from the store, not the disk.
- `health` reports the index: `nodes`, `edges`, `reindexDirty`, `scopeMatches`, `vaultChangedSinceReindex`. Run it
  when recall looks empty or wrong. `vaultChangedSinceReindex: true` means recent edits are invisible to recall
  until the owner runs `funes reindex`.

Diagnostics go to stderr, so stdout stays valid JSON.

## A star on a server

For a star that `funes serve` or the edge serves, replace `--vault <vault>` with `--url <endpoint>`. Off loopback
add `--token-file <file>`: the CLI reads the token from that file, so never print the file, never put a token on
the command line, and never copy one into the harness's own configuration.

    funes recall --json --url https://<host>/mcp/<star key> --token-file <file> -- "<query>"
    funes recall --json --url http://127.0.0.1:8787/mcp -- "<query>"

Use `--url` also in a sandbox that forbids writes outside the workspace: `--vault` opens the index for writing and
fails there with `attempt to write a readonly database`. The CLI refuses plain `http` off loopback. An edge star serves `recall`, `page`, `indexed_page` and `health`; a
token may allow fewer.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | ok |
| 1 | error (for example, no such page) |
| 2 | invalid (bad argument, unknown flag, vault path missing) |
| 3 | refused (the star's rules forbid the call) |
| 75 | busy (retry later) |

On a nonzero exit, read stderr; do not parse stdout. Do not retry codes 1, 2 or 3 unchanged.

## Out of scope

Anything that changes a vault or its index. Tell the user to run it themselves.
