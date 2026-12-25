# Codebase Context

[![npm version](https://img.shields.io/npm/v/codebase-context)](https://www.npmjs.com/package/codebase-context) [![license](https://img.shields.io/npm/l/codebase-context)](./LICENSE) [![node](https://img.shields.io/node/v/codebase-context)](https://github.com/PatrickSys/codebase-context/blob/master/package.json)

Helps coding agents find the right files, symbols, and team patterns in your repository via a local MCP server and CLI.

## Install

Requires **Node.js 22 or newer**. From your repository root, run:

```bash
npx -y codebase-context init
```

The setup wizard detects **Claude Code**, **Codex**, **Cursor**, and **OpenCode** and writes their local **stdio** MCP config. Restart your client and approve the server if prompted. `init` writes client config only; the first `map` or search builds the local index. For manual setup (including **Windsurf**, Gemini CLI, VS Code, and optional HTTP mode), see [Client setup](./docs/client-setup.md).

## First prompt

After restarting your AI client, paste this into a chat in your repository (one registration can serve multiple repos, so passing the path selects this repo):

> Use Codebase Context to find [feature] in this repository. Pass this repository's absolute path as `project`, wait for indexing if needed, and open the relevant source files.

## What you get

![Codebase Context search output with preflight card and ranked files](https://raw.githubusercontent.com/PatrickSys/codebase-context/master/docs/assets/search-query.png)
_Terminal output of an earlier version in `angular-spotify` (see [CLI guide](./docs/cli.md))._

- **Repository map (`map` / `codebase://context`):** architecture layers, team patterns, and example files before the agent searches.
- **Ranked code search (`search_codebase`):** up to six matches by default, with an edit preflight card when `intent="edit"`.
- **Static symbol references (`get_symbol_references`):** identifier occurrences across the repo (not a runtime call graph).
- **File relationships:** TypeScript/JavaScript imports and re-exports (Python and Go import navigation are not supported).
- **Team patterns & project memory:** observed file-level conventions (`get_team_patterns`) plus `remember` / `get_memory` for decisions and gotchas.
- **Review context:** separate `codebase-context-review` CLI binary that builds a diff packet from a committed Git diff ([guide](./docs/review-context.md)).

### CLI example

The same from the terminal, here in [p-limit](https://github.com/sindresorhus/p-limit) with 2.4.2 (output shortened):

```bash
npx -y codebase-context map
npx -y codebase-context search --query "limitFunction" --intent edit --limit 2 --json
```

```json
{
  "status": "success",
  "searchQuality": { "status": "ok", "confidence": 0.87 },
  "preflight": {
    "ready": false,
    "impact": {
      "coverage": "0/3 callers in results",
      "files": ["test.js", "index.test-d.ts", "benchmark.js"]
    }
  },
  "results": [
    { "file": "index.d.ts:1-59", "symbol": "LimitFunction", "score": 0.87 },
    { "file": "index.js:133-136", "symbol": "limitFunction:header", "score": 0.65 }
  ]
}
```

`ready: false` means: three files use this code and none of them is in the results, so open them before you edit.

## Local-first and storage

New projects start with local keyword search: no Docker, no GPU, no API key, and no embedding model download. Optional semantic search (`reindex --embeddings`) supports local Transformers, native Ollama (`EMBEDDING_PROVIDER=ollama`), or OpenAI-compatible endpoints (`EMBEDDING_PROVIDER=openai`). Config file paths and environment variables are documented in [Capabilities](./docs/capabilities.md).

Keep generated index files out of Git while sharing team memory:

```gitignore
.codebase-context/*
!.codebase-context/memory.json
```

## Honest limits

- **Benchmark reality:** The [benchmark report](https://github.com/PatrickSys/codebase-context/blob/master/docs/benchmark.md) and [prior report archive](https://github.com/PatrickSys/codebase-context/blob/master/docs/benchmark-prior-public-report.md) describe historical retrieval observations, not a winner or a coding-quality claim. In the 20-task retrieval comparison (run with Codebase Context's optional local embeddings, not the keyword-only default of today), `jCodeMunch` beat Codebase Context on expected-file coverage (27.1% vs 25.7%) with lower reported memory (`peakPrivateGb` 0.33 vs 2.90). Two full-agent pilot tasks cannot prove fewer tokens in general, and this historical evidence does not establish patch correctness or end-to-end coding quality.
- **Keyword search limits:** Default keyword search can miss natural-language questions whose vocabulary differs from the code. A high score is not proof an answer is right — open the cited files.
- **Size cap:** The default keyword index holds up to 5,000 chunks per project (source files are prioritized over tests). Raise it with `projects[].parsing.maxChunks` in config ([Capabilities](./docs/capabilities.md)).
- **Freshness and analyzers:** Dedicated analyzers cover Angular, React, Next.js, and NestJS; other languages use the generic analyzer. Run `npx -y codebase-context reindex` after changing ignore rules or large refactors.

## Docs

- [Client setup](./docs/client-setup.md) — per-client setup, routing, and optional HTTP mode
- [Capabilities](./docs/capabilities.md) — MCP tools, config file paths, and embedding providers
- [CLI guide](./docs/cli.md) — terminal commands and flags
- [Benchmark](https://github.com/PatrickSys/codebase-context/blob/master/docs/benchmark.md) — full tables, where other tools win, and reproduction limits
- [Contributing](https://github.com/PatrickSys/codebase-context/blob/master/CONTRIBUTING.md) · [Changelog](https://github.com/PatrickSys/codebase-context/blob/master/CHANGELOG.md)

Elastic-2.0. See [LICENSE](./LICENSE).
