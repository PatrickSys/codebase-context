# What our local code-context experiments show

## Front-end repo matrix (plan)

### Now

- Ship `.vue` / `.svelte` indexing, Nuxt/SvelteKit framework claims, and tighter Next.js route detection (SvelteKit `+` routes, Nuxt `app/pages/*.vue`).
- Re-run the five-repo smoke matrix after each fix; keep this section honest.

### Next

- Dedicated Vue/Nuxt and Svelte analyzers (patterns, route conventions) instead of generic-only SPA handling.
- Path-alias coverage for Vite/Nuxt `~/` and monorepo package exports beyond TypeScript `paths`.
- Markdown-heavy repos (docs sites) as a separate benchmark series.

### Done

- 2026-10-30: Cloned and exercised five OSS front-end repos (see table below); fixed SPA file gaps and Next.js false positives; added fixture tests in `tests/frontend-spa-indexing.test.ts`.

### Five-repo smoke (2026-10-30, `reindex --no-embeddings`, Node 22, this branch)

Clones: [shadcn-ui/taxonomy](https://github.com/shadcn-ui/taxonomy) (Next.js), [nuxt/ui](https://github.com/nuxt/ui), [angular/components](https://github.com/angular/components), [sveltejs/kit](https://github.com/sveltejs/kit), [vercel/turbo](https://github.com/vercel/turbo) (pnpm/turbo monorepo with UI apps).

| Repo | Init / reindex / status | Framework metadata | SPA sources in index | Symbol refs | Edit preflight (realistic query) |
| --- | --- | --- | --- | --- | --- |
| taxonomy (Next.js) | pass / pass / ready | Next.js detected | 94 `.tsx` indexed | `cn` useful (241 hits) | not ready — low confidence; top hit was relevant layout |
| nuxt/ui | pass / pass / ready | Nuxt detected (was missing) | **816** `.vue` indexed (was **0**) | `UButton` finds `Button.vue` imports | not ready — low confidence; stale-source hint on some queries |
| angular/components | pass / pass / ready | Angular patterns | TS/Angular only | `MatDialog` static refs OK | not ready — low confidence; dialog hits sensible |
| sveltejs/kit | pass / pass / ready | SvelteKit detected (monorepo deps) | **1011** `.svelte` indexed (was **0**) | `load` very noisy (587 lexical) | not ready — no longer mislabels SvelteKit tests as Next.js pages |
| vercel/turbo | pass / pass / ready; chunk cap warning | monorepo packages listed | UI via Next apps in `examples/` | `Button` finds UI components | not ready — low confidence; 5k chunk cap drops most of repo |

Known limits surfaced here (not fixed in this pass): default 5k chunk cap on very large repos, lexical `load`/`Button` ambiguity, edit preflight still conservative on broad natural-language queries, one Rust-generated TS parse warning in turbo.

---

## Reproducible niche benchmark

A frozen, rerunnable comparison on **18 tasks** (team-convention lookup, edit-preflight navigation, symbol retrieval) across **three public repos pinned by commit**: [angular-spotify](https://github.com/trungk18/angular-spotify) (TypeScript), [Excalidraw](https://github.com/excalidraw/excalidraw) (TypeScript) and [FastAPI](https://github.com/fastapi/fastapi) (Python). Tasks and expected path substrings live in `tests/fixtures/niche-benchmark-manifest.json`; comparator credits and rules live in `tests/fixtures/niche-benchmark-protocol.json`. Both fixtures were frozen on 2026-10-30 and the runner refuses to score if their SHA-256 differs from the frozen hashes. The checked-in evidence is `results/niche-benchmark-evidence.json` (generated 2026-10-30 on Linux, Node v22.23.4).

**Primary accuracy metric:** top-3 file hit rate (an expected path substring appears in the first three ranked paths returned for the task's query). **Efficiency metrics:** estimated tokens returned (UTF-8 bytes ÷ 4) and query latency; index time is reported separately in the evidence JSON.

### Rerun

```bash
pnpm install && pnpm run build
npm run benchmark:niche                      # all five lanes; writes benchmark-runs/niche-benchmark-evidence.json
node scripts/run-niche-benchmark.mjs --lanes codebase-context --skip-build --output benchmark-runs/niche.json
node scripts/run-niche-benchmark.mjs --validate-fixtures
```

Runs write to the gitignored `benchmark-runs/` folder by default, because the evidence records each checkout's absolute path. Replacing the checked-in `results/niche-benchmark-evidence.json` takes an explicit `--output results/niche-benchmark-evidence.json`.

**Prerequisites:** `git` and network access to clone the three pinned repos into `benchmark-repos/` (cloned with `core.autocrlf=false`, so Windows checkouts hold the same bytes as Linux ones). The comparator lanes also need `rg`, and `python3` with `jcodemunch-mcp` and `aider-chat`.

### Frozen results (2026-10-30, 18 tasks)

| Tool | Top-3 hit rate | Avg est. tokens | Avg query ms | Avg index ms |
| --- | ---: | ---: | ---: | ---: |
| **Codebase Context** | **50.0%** | 642 | 928 | 673 |
| [Aider](https://github.com/Aider-AI/aider) repo map | 22.2% | **95** | 1442 | 350 |
| [Repomix](https://github.com/yamadashy/repomix) (pack + section rank) | 11.1% | 5,559,174 | **114** | 286 |
| [jCodeMunch](https://github.com/jgravelle/jcodemunch-mcp) | 5.6% | **202** | 701 | **69** |
| [ripgrep](https://github.com/BurntSushi/ripgrep) (lexical baseline) | 5.6% | 5,001\* | **76** | 0 |

\*Ripgrep and Repomix token figures include large truncated raw payloads in this harness; treat them as upper-bound context cost, not model-ready bundles.

Where Codebase Context lost in that run:

- **Team-convention file ranking:** 0/6 top-3 file hits. `patterns` matched the expected signals but returned no ranked repo paths. Aider's repo map reached 33% on the same slice.
- **Payload size:** 642 estimated tokens on average, against 95 (Aider) and 202 (jCodeMunch).
- **Query latency:** 928 ms on average, against 76 ms for the ripgrep baseline (no index).
- **Per niche:** edit preflight was 4/6 (misses: `ex-ep-01`, `fa-ep-02`) and symbol retrieval 5/6 (miss: `as-sym-01`); see `byNiche` and `taskResults` in the evidence JSON.

### What this does not claim

- No patch correctness, agent productivity, or npm-package performance guarantees.
- Repomix is not a search engine; its lane records pack-generation cost plus section ranking.
- The table is the frozen run. Later code changes are measured by rerunning the same fixtures, not by editing them.
- The ContextBench and discovery families below are separate evidence and are not merged into this table.

---

This report describes local evidence from five ways of giving an AI coding agent context: Raw-native, Codebase Context, jCodeMunch, Repowise, and context-mode. The evidence is split into separate families because retrieval, repeated runs, full-agent observations, and a metered replay do not answer the same question. The families are not pooled into one score.

The clearest current finding is narrow: in this fixed retrieval setup, Codebase Context recovered 25.7% of expected gold files at 11.5% file precision, while fresh indexing had material local cost. These measurements do not show better completed coding tasks.

## Evidence families

| Evidence family | Attempts | Completed | Failed or otherwise excluded | What it answers |
| --- | ---: | ---: | ---: | --- |
| Corrected retrieval | 100 | 99 of 100 | 1 failed | Expected-file coverage, file precision, and reported `peakPrivateGb` |
| Repeated retrieval | 300 | 288 of 300 | 12 failed | Repeatability, setup, and runtime history |
| Full-agent pilot | 30 | 30 of 30 | 0 | Observed token and task-time results across two frozen tasks |
| Metered replay (excluded) | 100 | 100 counter records in historical summary | Tool-use validity unresolved | Why those replay records are not scored |

The first two families contain 400 retrieval attempts. The full-agent pilot and the metered replay remain separate from those retrieval measurements.

## Retrieval results

Expected-file coverage means expected gold files recovered divided by expected gold files, averaged within the corrected retrieval-only family. File precision means expected gold files recovered divided by all files returned. The table reports both alongside completion status and the reported `peakPrivateGb` telemetry field. The underlying unit of that field was not independently verified, so these values are not labelled as GiB or treated as install size.

| Tool | Completed | Failed | Expected-file coverage | File precision | Reported `peakPrivateGb` |
| --- | ---: | ---: | ---: | ---: | ---: |
| Raw search | 20/20 | 0 | 4.3% | 4.0% | 0.06 |
| Codebase Context | 20/20 | 0 | 25.7% | 11.5% | 2.90 |
| jCodeMunch | 20/20 | 0 | 27.1% | 11.0% | 0.33 |
| Repowise | 19/20 | 1 | 20.1% (failed run = 0) | 12.0% | 4.82 |
| context-mode | 20/20 | 0 | 16.8% | 11.7% | 0.15 |

The corrected retrieval family therefore includes 99 completed attempts and 1 failed attempt. Repowise is the only tool with a failed attempt in this table. Its 20.1% is failure-inclusive: the failed attempt is counted as zero. Raw search is a deterministic lexical adapter in this protocol, not a full normal coding-agent baseline. These values describe file retrieval and returned-file precision, not a coding score. The [sanitized evidence extract](../results/benchmark-presentation-evidence.json) records the exact values and source hashes.

## Paired token and time observation

The full-agent pilot used `gpt-5.4-mini-high`, with three runs per tool and task. It covers one frozen investigation task for each of two open-source codebases. The two tasks are PonyC and fmt. The paired tables compare the raw-native agent lane with Codebase Context; all five lanes remain available in the evidence extract.

### PonyC

| Tool | Input tokens | Cached input tokens | Output tokens | Reasoning output tokens | Task time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Raw search | 653,348 | 610,304 | 9,011 | 4,494 | 185,061 ms |
| Codebase Context | 223,558 | 190,976 | 5,564 | 3,024 | 114,664 ms |

### fmt

| Tool | Input tokens | Cached input tokens | Output tokens | Reasoning output tokens | Task time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Raw search | 290,186 | 272,384 | 7,567 | 4,024 | 142,002 ms |
| Codebase Context | 247,868 | 206,848 | 7,930 | 4,784 | 143,643 ms |

All values above are medians across three `gpt-5.4-mini-high` runs for the named task and tool. Cached input is included in input and must not be added to input again. Each column is aggregated independently. Codebase Context used fewer input tokens in both examples, but its median task time was slightly longer on fmt. This does not establish better answers or patches.

The prompt requested at most 12 shell or tool calls. The CLI did not hard-enforce that request. The result describes observed agent behavior, not universal or hard-call-controlled savings.

## What can be reproduced from the public repository

The public repository snapshot at commit `cc54fb5` contains the [benchmark script](https://github.com/PatrickSys/codebase-context/blob/cc54fb5aee50ec177402e459b23be0fe8da7836e/scripts/contextbench-runner.mjs), [benchmark rules](https://github.com/PatrickSys/codebase-context/blob/cc54fb5aee50ec177402e459b23be0fe8da7836e/tests/fixtures/contextbench-benchmark-protocol.json), and [20-task manifest](https://github.com/PatrickSys/codebase-context/blob/cc54fb5aee50ec177402e459b23be0fe8da7836e/tests/fixtures/contextbench-task-manifest.json). Those links were reachable on October 5, 2026; earlier local-commit links were not. You can validate the checked-in fixtures with:

```bash
node scripts/contextbench-runner.mjs --validate-fixtures
```

They show the test structure and task format. They are not a byte-for-byte copy of every file used by the measured sessions; all three file hashes differ from the later 30-session pilot. The manifest names tasks and base commits but does not contain their full problem statements or gold-context values. The exact machine-specific raw run directories behind the 100-attempt retrieval table, the 300-attempt repeatability history, and the 30-session agent pilot are not checked into the public repository, so this checkout cannot regenerate the reported tables with one command. The [original schema-2 retrieval summary](../results/contextbench-engineering-note-summary.json) is preserved from local commit `18e0a43a90fe67e9df0d728b2134e9d430469883`; the [sanitized evidence extract](../results/benchmark-presentation-evidence.json) preserves the exact values and hashes used for this presentation. Fixture validation checks fixture consistency, not the reported measurements.

Local session artifacts retained outside this public checkout record Windows x64 with 16 logical CPUs, about 24 GiB of RAM, Node.js 24.14.1, Claude Code 2.1.173, and `gpt-5.4-mini-high` for the later agent pilot. Readers cannot independently inspect those environment files from this checkout. Exact version pins for all five tools in the retrieval families were not captured consistently enough to publish a trustworthy version matrix.

This makes the public evidence partially reproducible: the method and current fixtures are inspectable, while the exact reported runs are not independently replayable from this checkout alone. The tables should be read as a transparent engineering report, not a paper-grade reproduction package.

## Method and limits

The retrieval percentages, precision values, and reported `peakPrivateGb` fields come from the corrected retrieval-only family. The repeated retrieval family is reported as completion and repeatability history rather than merged into that table. The full-agent pilot reports input, cached input, output, reasoning output, and task time for two frozen investigation tasks. The metered replay is retained as history only and excluded from effectiveness or token-saving claims while tool-use validity is unresolved.

A historical fresh isolated Codebase Context indexing observation with embeddings enabled used the Transformers provider and `Xenova/bge-small-en-v1.5`. Its median was about 12 minutes 31 seconds. This is a historical observation in methodology and limits, not a normal-use estimate or a cross-tool speed ranking.

That index observation does not describe normal warm use, incremental indexing, query latency, install time, or cross-tool index-speed ranking. Shared model-cache state, actual GPU use, the exact scan, analysis, embedding, and storage stage durations, and equivalent cold work across competitors were not established by that observation.

The benchmark does not measure patch correctness, end-to-end task completion, or a universal token or time result. It also does not combine the four evidence families into a pooled score. Setup and run failures remain part of the record so that incomplete attempts are visible.

Historical note: the [earlier public report archive](./benchmark-prior-public-report.md) contains a one-task official pilot and a separate 24-task discovery report. Those records and their comparator statuses remain separate, are not folded into this current four-family summary, and retain their claim gates.

See the [comparison table](./comparison-table.md) for the retrieval family in a compact form. The repository walkthrough is in the [demo](./demo.md).
