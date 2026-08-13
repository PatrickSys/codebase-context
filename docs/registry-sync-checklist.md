# Registry Sync Checklist

Use this checklist before changing repository or package metadata. The public wording should match the shipped product and the current evidence documents.

## Metadata

- Keep the package description exactly aligned with the shipped capability: `Local code search, project conventions, patterns, and memory for AI coding agents. Runs through MCP and keeps indexed code on your machine by default.`
- Keep the candidate package version at `2.3.0` until a separately approved release is prepared.
- Treat the v2.4 version and publish action as pending. Do not imply that npm or GitHub metadata has already changed.
- Keep README product wording, the package description, and the client setup guide consistent about local-by-default operation, MCP, code search, patterns, and memory.

## Evidence

- `docs/benchmark.md` must retain the four separate families: 100 corrected retrieval attempts, 300 repeated retrieval attempts, 30 full-agent pilot attempts, and 100 invalid-token replays.
- The retrieval table must show completion and failure counts, expected-file retrieval, and highest observed private process memory for all five local code-context tools.
- The paired token section must include both PonyC and fmt, full input, cached input, output, reasoning output, and task-time values, and the note that cached input is included in input.
- The paired token section must state that the prompt requested at most 12 shell or tool calls, the CLI did not hard-enforce that request, and the result describes observed agent behavior rather than a universal or hard-call-controlled savings result.
- The historical fresh isolated embedding-enabled index observation belongs in benchmark methodology and limits only. It must remain labeled as historical and must not be turned into a cross-tool speed claim.
- `docs/comparison-table.md` must use the same retrieval values and completion counts as the benchmark document. Do not merge the separate evidence families into one score.
- `docs/demo.md` must use sanitized repository-relative examples and link readers to the benchmark limitations when it refers to proof.

## Before A Release

- Re-read the benchmark, comparison table, capabilities reference, README, package description, and demo together.
- Confirm that failures and incomplete comparator evidence remain visible rather than being treated as successes.
- Confirm that the public wording does not promise patch correctness, universal token or time savings, or a universal coding result.
- Confirm that the v2.4 version, package publish, GitHub metadata, and deployment actions are still explicitly pending until separately approved.

Historical note: older discovery evidence remains part of repository history, but it is not mixed into the current five-tool retrieval summary.
