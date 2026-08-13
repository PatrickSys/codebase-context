# Client Setup

Codebase Context runs as a local MCP server: a tool your AI editor or command-line client can call while it works. In the normal `stdio` (standard input/output) setup, the client starts `npx -y codebase-context` when it needs the server.

The instructions below were checked on Windows on 2026-08-11. Each client section says exactly how far that check went:

| Status                         | What it means                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| **Connected locally**          | The isolated client started and connected to the server.                                   |
| **Config recognized locally**  | The isolated client found the config but still required approval before loading it.        |
| **Config written locally**     | The isolated command wrote the expected config. A live agent session was not claimed.      |
| **Official instructions only** | The config follows current official docs, but this client was not fully exercised locally. |

These checks cover setup and startup state. They do not measure how an agent handles a coding task.

## Claude Code

**Status:** Config written locally

**Checked:** 2026-08-11 with Claude Code 2.1.226

**Scope:** Choose user scope for all projects or project scope for one repository.

User setup:

```bash
claude mcp add --scope user codebase-context -- npx -y codebase-context
```

Project setup:

```bash
claude mcp add --scope project codebase-context -- npx -y codebase-context
```

The project command writes `.mcp.json` with a `mcpServers` entry. Claude asks the user to approve project servers before loading them.

**What was checked:** The project command wrote the expected stdio command and arguments, and `claude mcp get` found the entry pending approval.

**Limit:** The user must approve a project-scoped server. Current Claude also supports HTTP, so the old stdio-only statement is stale.

**Official docs:** https://code.claude.com/docs/en/mcp

## Codex CLI

**Status:** Config written locally

**Checked:** 2026-08-11 with Codex CLI 0.147.0

**Scope:** The command writes user config. A trusted project can use a project `.codex/config.toml` instead.

```bash
codex mcp add codebase-context -- npx -y codebase-context
```

Equivalent project config:

```toml
[mcp_servers.codebase-context]
command = "npx"
args = ["-y", "codebase-context"]
```

**What was checked:** The command ran with an isolated `CODEX_HOME`, wrote `config.toml`, and `codex mcp get` returned the same command and arguments.

**Limit:** The CLI command is user-scoped. A trusted project can instead use .codex/config.toml. The double dash is required.

**Official docs:** https://developers.openai.com/codex/mcp/

## Gemini CLI

**Status:** Config written locally

**Checked:** 2026-08-11 with Gemini CLI 0.41.1

**Scope:** User or project.

User setup:

```bash
gemini mcp add --scope user codebase-context npx -y codebase-context
```

Project setup:

```bash
gemini mcp add --scope project codebase-context npx -y codebase-context
```

Gemini writes an `mcpServers` entry in its settings. Claude, Codex, and Copilot CLI use `--`; Gemini does not.

**What was checked:** Both commands wrote the expected config in isolated homes and projects. The user-scoped list found the server as disconnected; no live agent connection was claimed.

**Limit:** Gemini does not use the double-dash separator. The isolated project-scoped list did not enumerate the project entry, so only config generation is proved.

**Official docs:** https://geminicli.com/docs/tools/mcp-server/

## Cursor

**Status:** Config recognized locally

**Checked:** 2026-08-11 with Cursor 3.15.6 and Cursor Agent 2026.04.17-787b533

**Scope:** Project.

Create `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "codebase-context": {
      "command": "npx",
      "args": ["-y", "codebase-context"]
    }
  }
}
```

Checked config shape: `.cursor/mcp.json with mcpServers.codebase-context command npx and args [-y, codebase-context]`.

**What was checked:** Cursor Agent loaded the isolated workspace config and showed the server pending approval.

**Limit:** User approval is required. The official one-click route exists, but a generated deep link was not accepted as proof.

**Official docs:** https://docs.cursor.com/context/model-context-protocol

## VS Code with GitHub Copilot

**Status:** Official instructions only

**Checked:** 2026-08-11 against VS Code 1.125.1 help and current official docs

**Scope:** User command or workspace config; not locally runtime-tested.

Official user command:

```powershell
code --add-mcp '{"name":"codebase-context","command":"npx","args":["-y","codebase-context"]}'
```

Deterministic workspace config at `.vscode/mcp.json`:

```json
{
  "servers": {
    "codebase-context": {
      "command": "npx",
      "args": ["-y", "codebase-context"]
    }
  }
}
```

**What was checked:** Local CLI help exposes `--add-mcp`. An isolated GUI launch could not provide deterministic completion, so it was not counted as a local runtime check.

**Limit:** The command is official but not accepted as a completed local runtime test. Workspace config remains the deterministic manual fallback.

**Official docs:** https://code.visualstudio.com/docs/agent-customization/mcp-servers

## GitHub Copilot CLI

**Status:** Config written locally

**Checked:** 2026-08-11 with GitHub Copilot CLI 1.0.24

**Scope:** User config.

```bash
copilot mcp add codebase-context -- npx -y codebase-context
```

**What was checked:** The command ran with an isolated `--config-dir` and wrote the expected `mcp-config.json` command, arguments, and tool filter.

**Limit:** The CLI writes user configuration by default. VS Code workspace mcp.json is a separate surface.

**Official docs:** https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers

## OpenCode

**Status:** Connected locally

**Checked:** 2026-08-11 with stable OpenCode 1.18.5

**Scope:** Project.

Create `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "codebase-context": {
      "type": "local",
      "command": ["npx", "-y", "codebase-context"],
      "enabled": true,
      "timeout": 120000
    }
  }
}
```

Checked config shape: `opencode.json with a local command array and timeout 120000`.

The longer timeout is intentional because the isolated cold start took about 38 seconds while `npx` prepared the package and server.

**What was checked:** With home, config, data, cache, temporary, and workspace paths redirected to an isolated directory, `opencode mcp list` connected to exactly this server.

**Limit:** Stable OpenCode 1.x and beta OpenCode 2 use different native config shapes. The stable V1 shape is the public default; do not mix schemas.

**Official docs:** https://opencode.ai/docs/mcp-servers/

## Windsurf

**Status:** Official instructions only

**Checked:** 2026-08-11 against current official docs; Windsurf was not installed locally

**Scope:** User config.

Create `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "codebase-context": {
      "command": "npx",
      "args": ["-y", "codebase-context"]
    }
  }
}
```

Checked config shape: `~/.codeium/windsurf/mcp_config.json with mcpServers.codebase-context command npx and args [-y, codebase-context]`.

**What was checked:** The config shape was checked against the current official page. The local client was unavailable.

**Limit:** Current ownership and local behavior are not independently verified on this machine; publish as official config, not locally tested.

**Official docs:** https://docs.windsurf.com/windsurf/cascade/mcp

## Optional shared HTTP server

Use `stdio` for the simplest setup. HTTP is useful when several clients need to share one long-running process:

```bash
npx -y codebase-context --http
npx -y codebase-context --http --port 4000
```

The default endpoint is `http://127.0.0.1:3100/mcp`. Copyable examples are available in [`templates/mcp/stdio/.mcp.json`](../templates/mcp/stdio/.mcp.json) and [`templates/mcp/http/.mcp.json`](../templates/mcp/http/.mcp.json).

Client support for HTTP differs. Follow that client's official docs and keep stdio as the fallback.

## Project routing contract

Some MCP clients tell tools which repository folders are currently open. MCP calls those folders workspace roots. A roots-capable host is simply a client that sends that list.

Automatic multi-project routing is evidence-backed only when the MCP host announces workspace roots. Treat that as the primary path.

If the host does not send roots, or still cannot tell which project is active, use one of these explicit fallbacks:

- start the server with one project path
- set `CODEBASE_ROOT`
- retry a tool call with `project`

When several projects are available and none can be selected safely, the server returns `selection_required` instead of guessing.

Check these three flows:

1. **Single project** - call `search_codebase` or `get_codebase_metadata`; routing is automatic.
2. **Multiple projects on a roots-capable host** - open two repositories or a monorepo, then call `codebase://context`.
3. **Ambiguous or no-roots selection** - start without a project path, call `search_codebase`, then retry with `project` set to a listed path.

The `project` value can be a repository path, a file path, a `file://` URI, or a relative monorepo path such as `apps/dashboard`.

## Test a local build

Build the source checkout:

```bash
pnpm build
```

Then replace the `npx` command in your client config with the local entry point:

```json
{
  "mcpServers": {
    "codebase-context": {
      "command": "node",
      "args": ["<path-to-checkout>/dist/index.js"]
    }
  }
}
```

For one explicit project, append its path to the arguments or set `CODEBASE_ROOT`.
