# Current retrieval comparison

This table summarizes the corrected retrieval-only family across five local code-context tools. It is a comparison of expected-file retrieval and observed private process memory, not a combined score for coding work.

| Tool | Completed | Failed | Expected-file retrieval | Highest observed private process memory |
| --- | ---: | ---: | ---: | ---: |
| Raw search | 20/20 | 0 | 4.3% | 0.06 GiB |
| Codebase Context | 20/20 | 0 | 25.7% | 2.90 GiB |
| jCodeMunch | 20/20 | 0 | 27.1% | 0.33 GiB |
| Repowise | 19/20 | 1 | 20.1% (failed run = 0) | 4.82 GiB |
| context-mode | 20/20 | 0 | 16.8% | 0.15 GiB |

## Reading notes

- Expected-file retrieval means the percentage of files returned that matched the frozen task's expected files, averaged within the corrected retrieval-only family.
- The table covers 100 attempts: 99 completed and 1 failed. Repowise completed 19 of 20 attempts; the other tools completed 20 of 20.
- Repowise's 20.1% is failure-inclusive: its failed attempt is counted as zero.
- Private memory is the highest observed private process memory in this family. It is not install size or steady-state idle memory.
- The full-agent pilot, paired token observations, repeated retrieval history, and invalid-token replay are separate evidence families. Their values should not be added to this table.
- The measurements do not establish patch correctness or end-to-end task completion. They also do not establish a universal token, time, or coding result.

Historical note: an older discovery-only comparison and its current-result block remain in repository history. That earlier material is not combined with this retrieval table.
