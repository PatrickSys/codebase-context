# More than 500 benchmark runs across five local code-context tools

This report describes local evidence from five ways of giving an AI coding agent context: Raw search, Codebase Context, jCodeMunch, Repowise, and context-mode. The evidence is split into separate families because retrieval, repeated runs, full-agent observations, and an invalid replay do not answer the same question.

## Evidence families

| Evidence family | Attempts | Completed | Failed or otherwise excluded | What it answers |
| --- | ---: | ---: | ---: | --- |
| Corrected retrieval | 100 | 99 of 100 | 1 failed | Expected-file retrieval and highest observed private memory |
| Repeated retrieval | 300 | 288 of 300 | 12 failed | Repeatability, setup, and runtime history |
| Full-agent pilot | 30 | 30 of 30 | 0 | Observed token and task-time results across two frozen tasks |
| Invalid-token replay | 100 | 0 completed with tool use | 100 retained as discarded experiment history | Why those replay records are not scored |

There are 530 attempt records in total. The first two families contain 400 retrieval attempts. The full-agent pilot and the invalid-token replay remain separate from those retrieval measurements.

## Retrieval results

Expected-file retrieval means how often a tool returned the files that the frozen task expected, averaged within the corrected retrieval-only family. The table reports the completion status for that family beside the retrieval percentage and the highest observed private process memory. Private memory is not install size or steady-state idle memory.

| Tool | Completed | Failed | Expected-file retrieval | Highest observed private process memory |
| --- | ---: | ---: | ---: | ---: |
| Raw search | 20/20 | 0 | 4.3% | 0.06 GiB |
| Codebase Context | 20/20 | 0 | 25.7% | 2.90 GiB |
| jCodeMunch | 20/20 | 0 | 27.1% | 0.33 GiB |
| Repowise | 19/20 | 1 | 20.1% (failed run = 0) | 4.82 GiB |
| context-mode | 20/20 | 0 | 16.8% | 0.15 GiB |

The corrected retrieval family therefore includes 99 completed attempts and 1 failed attempt. Repowise is the only tool with a failed attempt in this table. Its 20.1% is failure-inclusive: the failed attempt is counted as zero. These values describe file retrieval, not a single score for coding work.

## Paired token and time observation

The full-agent pilot used `gpt-5.4-mini-high`, with three runs per tool and task. It covers one frozen investigation task for each of two open-source codebases. PonyC is the selected first-read example; fmt is included as the second task so the benchmark does not present the first example as the whole pilot.

### PonyC

The first-read labels are:

- Raw search: 653,348 input tokens
- Codebase Context: 223,558 input tokens*

| Tool | Input tokens | Cached input tokens | Output tokens | Reasoning output tokens | Task time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Raw search | 653,348 | 610,304 | 9,011 | 4,494 | 185,061 ms |
| Codebase Context | 223,558 | 190,976 | 5,564 | 3,024 | 114,664 ms |

### fmt

| Tool | Input tokens | Cached input tokens | Output tokens | Reasoning output tokens | Task time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Raw search | 290,186 | 272,384 | 7,567 | 4,024 | 142,002 ms |
| Codebase Context | 247,868 | 206,848 | 7,930 | 4,784 | 143,643 ms |

All values above are medians across three `gpt-5.4-mini-high` runs for the named task and tool. Cached input is included in input and must not be added to input again. The asterisk marks the selected PonyC example; it is an observed result for one frozen investigation task, not a promise about every repository or task.

The prompt requested at most 12 shell or tool calls. The CLI did not hard-enforce that request. The result describes observed agent behavior, not universal or hard-call-controlled savings.

## What can be reproduced from the public repository

The repository snapshot at commit `a8e354e` contains the [benchmark script](https://github.com/PatrickSys/codebase-context/blob/a8e354e23826df3edbf4ae4dd50d6c494559d7f9/scripts/contextbench-runner.mjs), [benchmark rules](https://github.com/PatrickSys/codebase-context/blob/a8e354e23826df3edbf4ae4dd50d6c494559d7f9/tests/fixtures/contextbench-benchmark-protocol.json), and [20 test tasks](https://github.com/PatrickSys/codebase-context/blob/a8e354e23826df3edbf4ae4dd50d6c494559d7f9/tests/fixtures/contextbench-task-manifest.json). You can validate those checked-in files with:

```bash
node scripts/contextbench-runner.mjs --validate-fixtures
```

They show the current test structure and task format. They are not a byte-for-byte copy of every file used by the measured sessions; all three file hashes differ from the later 30-session pilot. The exact machine-specific raw run directories behind the 100-attempt retrieval table, the 300-attempt repeatability history, and the 30-session agent pilot are not checked into the public repository, so this checkout cannot regenerate the published tables with one command.

Local session artifacts retained outside this public checkout record Windows x64 with 16 logical CPUs, about 24 GiB of RAM, Node.js 24.14.1, Claude Code 2.1.173, and `gpt-5.4-mini-high` for the later agent pilot. Readers cannot independently inspect those environment files from this checkout. Exact version pins for all five tools in the retrieval families were not captured consistently enough to publish a trustworthy version matrix.

This makes the public evidence partially reproducible: the method and current fixtures are inspectable, while the exact reported runs are not independently replayable from this checkout alone. The tables should be read as a transparent engineering report, not a paper-grade reproduction package.

## Method and limits

The retrieval percentages and memory figures come from the corrected retrieval-only family. The repeated retrieval family is reported as completion and repeatability history rather than merged into that table. The full-agent pilot reports input, cached input, output, reasoning output, and task time for two frozen investigation tasks. The invalid-token replay is retained as history only because it completed with no tool use.

A historical fresh isolated Codebase Context indexing observation with embeddings enabled used the Transformers provider and `Xenova/bge-small-en-v1.5`. Its median was about 12 minutes 31 seconds. This is a historical observation in methodology and limits, not a normal-use estimate or a cross-tool speed ranking.

That index observation does not describe normal warm use, incremental indexing, query latency, install time, or cross-tool index-speed ranking. Shared model-cache state, actual GPU use, the exact scan, analysis, embedding, and storage stage durations, and equivalent cold work across competitors were not established by that observation.

The benchmark does not measure patch correctness, end-to-end task completion, or a universal token or time result. It also does not combine the four evidence families into a pooled score. Setup and run failures remain part of the record so that incomplete attempts are visible.

Historical note: an older discovery-only report and its comparator statuses remain in repository history. They are not folded into this current four-family summary.

See the [comparison table](./comparison-table.md) for the retrieval family in a compact form. The repository walkthrough is in the [demo](./demo.md).
