# Codebase Context

[![npm version](https://img.shields.io/npm/v/codebase-context)](https://www.npmjs.com/package/codebase-context) [![license](https://img.shields.io/npm/l/codebase-context)](./LICENSE) [![node](https://img.shields.io/node/v/codebase-context)](https://github.com/PatrickSys/codebase-context/blob/master/package.json)

## Your coding agent doesn't understand your codebase.

Coding agents can read files, but they still have to discover how your repository is organized, which patterns your team follows, and which examples are worth copying.

Codebase Context gives an agent a local view of that information through code search, team patterns, strong examples, and project memory. It runs as an MCP server - a local tool that your editor or command-line agent can call while it works - and keeps the index on your machine by default.

## Set up your AI client

Most clients can start Codebase Context directly with `npx`. Node.js 18 or newer is required. Choose the client you use:

| Client                      | Shortest current setup                                                       |
| --------------------------- | ---------------------------------------------------------------------------- |
| Claude Code                 | `claude mcp add --scope project codebase-context -- npx -y codebase-context` |
| Codex CLI                   | `codex mcp add codebase-context -- npx -y codebase-context`                  |
| Gemini CLI                  | `gemini mcp add --scope project codebase-context npx -y codebase-context`    |
| Cursor                      | Add `.cursor/mcp.json`                                                       |
| VS Code with GitHub Copilot | Add `.vscode/mcp.json`                                                       |
| GitHub Copilot CLI          | `copilot mcp add codebase-context -- npx -y codebase-context`                |
| OpenCode                    | Add `opencode.json`                                                          |
| Windsurf                    | Add `~/.codeium/windsurf/mcp_config.json`                                    |

The [client setup guide](./docs/client-setup.md) has the exact commands and config for every client, plus what was checked locally and what still relies on official instructions.

The default connection is `stdio` (standard input/output): your client starts the server when it needs it. To share one long-running server between clients, start the optional local-only endpoint at `http://127.0.0.1:3100/mcp` with `npx -y codebase-context --http`.

## What your agent gets

### Relevant code

`search_codebase` ranks files and symbols for the task instead of returning an unstructured dump. The agent can ask for a compact result first, then read the code it needs.

### Team patterns and examples

`get_team_patterns` shows the approaches used in the repository and points to representative files. Dedicated analyzers add framework-specific context for Angular, React, Next.js, and NestJS; the generic analyzer covers other stacks.

### Project memory

`remember` stores a convention, decision, gotcha, or past failure for the project. `get_memory` retrieves relevant entries in later sessions, including when the agent or editor changes.

## How it works

1. **Index locally.** Codebase Context scans the project, builds a keyword index, and creates local semantic embeddings - numeric representations used to match code by meaning as well as exact words.
2. **Understand the repository.** The agent can request a compact codebase map with structure, patterns, and representative files.
3. **Find the code for the task.** Search returns ranked files and symbols; the agent reads the selected files before editing.

The same information is available from the terminal:

```bash
# Repository structure, patterns, and representative files
npx -y codebase-context map

# Ranked code search
npx -y codebase-context search --query "auth middleware"

# Current team patterns
npx -y codebase-context patterns
```

One server can route across several repositories. If the AI client tells the server which repository folders are open (called workspace roots in MCP), routing is automatic. When the active project is ambiguous, the tool asks for a `project` path instead of guessing.

## See it

These are real CLI results from the open-source `angular-spotify` repository.

**Patterns and representative files**

![Codebase Context showing repository patterns and representative files](https://raw.githubusercontent.com/PatrickSys/codebase-context/master/docs/assets/patterns.png)

The map shows the patterns found in the project, how common they are, and files that demonstrate them.

**Search before an edit**

![Codebase Context showing a ranked search and edit preflight](https://raw.githubusercontent.com/PatrickSys/codebase-context/master/docs/assets/search-query.png)

The search result shows ranked files, relevant project patterns, and what the agent should read before it changes code.

More examples are available in the [CLI gallery](./docs/cli.md) and [walkthrough](https://github.com/PatrickSys/codebase-context/blob/master/docs/demo.md).

## Privacy

Code and indexes stay on the machine with the default local embedding provider. Docker, a GPU, and an API key are not required.

Cloud embeddings are optional. If you select a cloud provider, code chunks are sent to that provider to create the search index. The provider, model, project root, and local HTTP port can be changed through environment variables or the project config; see the [capabilities reference](./docs/capabilities.md).

This is the privacy boundary of Codebase Context itself. Your AI client may send search results or file contents to the model provider configured in that client. Codebase Context does not control that connection. If you commit and push `.codebase-context/memory.json`, the recorded project memory also travels with the repository.

Generated indexes belong in `.gitignore`. Project memory can be kept in version control when the team wants to share it:

```gitignore
.codebase-context/*
!.codebase-context/memory.json
```

## Evidence

Codebase Context runs locally through the Model Context Protocol (MCP), with indexed code kept on your machine by default.

Its ranked code search combines **Match words**, **Search by meaning**, and **Rank results** to give the agent ranked files, a best example, project patterns, relationships, and relevant memory before they edit.

The [benchmark](https://github.com/PatrickSys/codebase-context/blob/master/docs/benchmark.md) covers more than 500 benchmark runs across five local code-context tools. It keeps four evidence families separate: 100 corrected retrieval attempts (99 completed, 1 failed), 300 repeated retrieval attempts (288 completed, 12 failed), a 30-attempt full-agent pilot (30 completed across two tasks), and 100 invalid-token replays (0 completed with tool use). The families answer different questions and are not combined into one score.

The retrieval results report expected-file retrieval and highest observed private process memory for the corrected retrieval family. The memory figure is not install size or steady-state idle memory. The full-agent pilot covers two frozen investigation tasks. In the selected PonyC example, the median of three gpt-5.4-mini-high runs was 653,348 input tokens for Raw search and 223,558 input tokens for Codebase Context*. This is observed agent behavior, not a universal or hard-call-controlled savings claim.

The prompt requested at most 12 shell or tool calls, but the CLI did not hard-enforce that request. Cached input is included in input. The benchmark does not establish patch correctness or a universal improvement on coding tasks; its method and failures are documented so the measurements can be inspected rather than taken on trust.

\* The full token breakdown and limitations are in the [benchmark method](https://github.com/PatrickSys/codebase-context/blob/master/docs/benchmark.md#paired-token-and-time-observation).

## Limits

- Local semantic indexing does more work than a plain text index, especially on a fresh checkout and CPU-only machine.
- Retrieval measurements describe expected-file retrieval and private process memory, not patch correctness or end-to-end coding quality.
- The paired token observation covers two frozen investigation tasks and records observed agent behavior; it is not a universal token or time guarantee.
- Setup checks differ by client. The detailed guide distinguishes a written config, a config recognized by the client, a local connection, and instructions checked only against official docs.
- Framework-specific analysis is deepest for Angular, React, Next.js, and NestJS. Other projects use the generic analyzer and the language parsers available for that stack.
- The default searchable-chunk limit is 5,000 per project. Larger repositories can raise it in `.codebase-context/config.json`.
- Automatic multi-project routing depends on the MCP client sharing workspace roots; otherwise the agent must provide a project path.

## Reference

- [Client setup](./docs/client-setup.md#client-setup) - commands, config, proof level, and client limits
- [Capabilities](./docs/capabilities.md) - tools, response fields, routing, and configuration
- [CLI](./docs/cli.md) - terminal commands and example output
- [Benchmark](https://github.com/PatrickSys/codebase-context/blob/master/docs/benchmark.md) - method, measurements, and failures
- [Demo](https://github.com/PatrickSys/codebase-context/blob/master/docs/demo.md) - a complete repository walkthrough
- [Motivation](https://github.com/PatrickSys/codebase-context/blob/master/MOTIVATION.md) - the design problem and research background
- [Contributing](https://github.com/PatrickSys/codebase-context/blob/master/CONTRIBUTING.md) - local development and evaluation commands
- [Changelog](https://github.com/PatrickSys/codebase-context/blob/master/CHANGELOG.md) - release history

Elastic-2.0. See [LICENSE](./LICENSE).
