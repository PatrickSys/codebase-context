import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');

type GateComparator = {
  comparatorName: string;
  status: string;
};

type GateArtifact = {
  gate: {
    status: string;
    claimAllowed: boolean;
    baseline: {
      status: string;
      missingMetrics?: string[];
    };
    comparators: GateComparator[];
  };
};

type ComparatorArtifact = {
  status: string;
  averageFirstRelevantHit?: number | null;
};

type ComparatorEvidence = Record<string, ComparatorArtifact>;

type PackageManifest = {
  files: string[];
  engines: {
    node: string;
  };
};

function readText(relPath: string): string {
  return readFileSync(resolve(root, relPath), 'utf8');
}

function readOptionalText(relPath: string): string | null {
  const absPath = resolve(root, relPath);
  if (!existsSync(absPath)) {
    return null;
  }

  return readFileSync(absPath, 'utf8');
}

function readJson<T>(relPath: string): T {
  return JSON.parse(readText(relPath)) as T;
}

const gateArtifact = readJson<GateArtifact>('results/gate-evaluation.json');
const comparatorEvidence = readJson<ComparatorEvidence>('results/comparator-evidence.json');
const packageManifest = readJson<PackageManifest>('package.json');

const benchmarkDoc = readText('docs/benchmark.md');
const comparisonDoc = readText('docs/comparison-table.md');
const registryChecklist = readText('docs/registry-sync-checklist.md');
const readme = readText('README.md');
const capabilities = readText('docs/capabilities.md');
const cliGallery = readText('docs/cli.md');
const demo = readText('docs/demo.md');
const spec = readOptionalText('.planning/SPEC.md');
const roadmap = readOptionalText('.planning/ROADMAP.md');
const milestones = readOptionalText('.planning/MILESTONES.md');

function expectContains(text: string, snippets: string[]): void {
  for (const snippet of snippets) {
    expect(text).toContain(snippet);
  }
}

describe('proof truth surfaces', () => {
  it('reads the current blocked discovery artifacts', () => {
    expect(gateArtifact.gate.status).toBeTruthy();
    expect(typeof gateArtifact.gate.claimAllowed).toBe('boolean');
    expect(comparatorEvidence['raw Claude Code']).toBeDefined();
    expect(comparatorEvidence['codebase-memory-mcp']).toBeDefined();
  });

  it('keeps the current benchmark families and retrieval results aligned', () => {
    expectContains(benchmarkDoc, [
      'More than 500 benchmark runs across five local code-context tools',
      'Corrected retrieval | 100 | 99 of 100 | 1 failed',
      'Repeated retrieval | 300 | 288 of 300 | 12 failed',
      'Full-agent pilot | 30 | 30 of 30 | 0',
      'Invalid-token replay | 100 | 0 completed with tool use',
      '| Codebase Context | 20/20 | 0 | 25.7% | 2.90 GiB |',
      '| Repowise | 19/20 | 1 | 20.1% (failed run = 0) | 4.82 GiB |',
      'Its 20.1% is failure-inclusive: the failed attempt is counted as zero.'
    ]);
    expectContains(comparisonDoc, [
      'Current retrieval comparison',
      '| Codebase Context | 20/20 | 0 | 25.7% | 2.90 GiB |',
      '| Repowise | 19/20 | 1 | 20.1% (failed run = 0) | 4.82 GiB |',
      "Repowise's 20.1% is failure-inclusive",
      'The table covers 100 attempts: 99 completed and 1 failed.'
    ]);
    expectContains(registryChecklist, [
      'four separate families',
      'Do not merge the separate evidence families into one score.'
    ]);
  });

  it('documents the paired-token observation without turning it into a universal claim', () => {
    expectContains(benchmarkDoc, [
      'Raw search: 653,348 input tokens',
      'Codebase Context: 223,558 input tokens*',
      'Cached input is included in input and must not be added to input again.',
      'The CLI did not hard-enforce that request.',
      'not universal or hard-call-controlled savings'
    ]);
    expectContains(registryChecklist, [
      'both PonyC and fmt',
      'cached input is included in input',
      'the CLI did not hard-enforce that request'
    ]);
  });

  it('keeps the old discovery gate out of the current public benchmark', () => {
    for (const publicSurface of [benchmarkDoc, comparisonDoc, registryChecklist]) {
      expect(publicSurface).not.toContain('claimAllowed');
      expect(publicSurface).not.toContain('averageFirstRelevantHit');
    }
    expectContains(benchmarkDoc, [
      'Historical note: an older discovery-only report',
      'not folded into this current four-family summary'
    ]);
  });

  it('keeps package-facing evidence plain and detailed gate fields off the README', () => {
    expectContains(readme, [
      '## Evidence',
      'keeps four evidence families separate',
      'does not establish patch correctness'
    ]);
    expect(readme).not.toContain(gateArtifact.gate.status);
    expect(readme).not.toContain('claimAllowed');
    expectContains(capabilities, [
      'Public benchmark families',
      '100 corrected retrieval attempts',
      '30 full-agent pilot attempts'
    ]);
    expectContains(demo, [
      'observed local evidence and its limitations',
      'not a universal performance or coding result'
    ]);
  });

  it('ships a closed documentation link chain and a runnable demo', () => {
    expect(packageManifest.files).toEqual(
      expect.arrayContaining([
        'docs/benchmark.md',
        'docs/comparison-table.md',
        'docs/demo.md'
      ])
    );
    expect(packageManifest.engines.node).toBe('>=18.0.0');
    expectContains(demo, [
      'open a terminal in the repository you want to inspect',
      'npx -y codebase-context reindex',
      'npx -y codebase-context map --json',
      'npx -y codebase-context search --query "auth headers" --intent edit --limit 3 --json',
      'npx -y codebase-context patterns --category state --json'
    ]);
    expect(demo).not.toContain('$env:CODEBASE_ROOT');
    expect(demo.indexOf('codebase-context reindex')).toBeLessThan(
      demo.indexOf('codebase-context map --json')
    );
    expect(capabilities).not.toContain('Claude Desktop');
    expect(capabilities).not.toContain('All commands accept `--json`');
    expectContains(capabilities, ['pnpm run eval -- <codebaseA>']);
    expect(cliGallery).not.toContain('Every command supports --json');
  });

  it('states the public benchmark reproduction boundary', () => {
    expectContains(benchmarkDoc, [
      'What can be reproduced from the public repository',
      'node scripts/contextbench-runner.mjs --validate-fixtures',
      'a8e354e23826df3edbf4ae4dd50d6c494559d7f9',
      'cannot regenerate the published tables with one command',
      'partially reproducible',
      'not a paper-grade reproduction package'
    ]);
    expect(benchmarkDoc).not.toContain('30, 36, 21, 38, 20, 21');
    expectContains(readme, [
      'The full-agent pilot covers two frozen investigation tasks.',
      'In the selected PonyC example'
    ]);
  });

  it('keeps shared planning summaries aligned to the same proof posture', () => {
    if (!spec || !roadmap || !milestones) {
      return;
    }

    expectContains(spec, ['[PROOF-02]', 'discovery benchmark', 'claimAllowed: false']);
    expectContains(roadmap, [
      'Phase 28: Keep Discovery Proof Honest and Align Truth Surfaces',
      'claimAllowed: false'
    ]);
    expectContains(milestones, ['What Phase 28 aligned:', 'claimAllowed: false']);
  });
});
