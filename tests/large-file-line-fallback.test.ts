import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';
import { analyzerRegistry } from '../src/core/analyzer-registry.js';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { CodebaseSearcher } from '../src/core/search.js';
import type { CodeChunk } from '../src/types/index.js';

const importLine = 'import { preparePayload } from "./payload-support.js";';
const functionName = 'distinctFixtureFunction';
const registration = 'uniqueTopLevelRegistration';
const declaration = `function ${functionName}() {}`;
const byteLimitedSource = [
  importLine,
  ...Array<string>(6).fill('preparePayload();'),
  declaration,
  ...Array<string>(6).fill('preparePayload();'),
  `${registration}("${'x'.repeat(500_000)}");`,
  ...Array<string>(6).fill('preparePayload();'),
  'function finishPayload() {}'
].join('\n');
const lineLimitedSource = `${importLine}\n${declaration}\n${'// Padding\n'.repeat(10_000)}${registration}();`;

function expectSourceCoverage(source: string, chunks: CodeChunk[]): void {
  const lines = source.split('\n');
  const covered = new Uint8Array(lines.length);
  for (const { startLine, endLine, content } of chunks) {
    expect(startLine).toBeGreaterThanOrEqual(1);
    expect(endLine).toBeGreaterThanOrEqual(startLine);
    expect(endLine).toBeLessThanOrEqual(lines.length);
    expect(
      content === lines.slice(startLine - 1, endLine).join('\n'),
      `source lines ${startLine}-${endLine}`
    ).toBe(true);
    covered.fill(1, startLine - 1, endLine);
  }
  expect(covered.indexOf(0) + 1, 'first uncovered source line (0 means complete coverage)').toBe(0);
}

it.each([
  { limit: 'byte', filePath: '/virtual/payload.js', source: byteLimitedSource },
  { limit: 'line', filePath: '/virtual/many-lines.js', source: lineLimitedSource }
])(
  'retains all source lines when the file exceeds the AST chunking $limit limit',
  async ({ filePath, source }) => {
    const result = await new GenericAnalyzer().analyze(filePath, source, {
      includeScopePrefix: false
    });

    expect(result.metadata.treeSitterGrammar).toBeTruthy();
    expectSourceCoverage(source, result.chunks);
    expect(
      result.chunks.find(({ metadata }) => metadata.componentName === functionName)
    ).toMatchObject({
      componentType: 'function',
      tags: ['function'],
      metadata: {
        componentName: functionName,
        componentType: 'function',
        importSection: importLine
      }
    });
    expect(result.metadata.chunkStrategy).toBe('line-or-component');
    expect(result.metadata).not.toHaveProperty('symbolAware');
    for (const chunk of result.chunks) {
      expect(chunk.metadata).not.toHaveProperty('symbolAware');
    }
  }
);

it('keeps regex component chunks and covers the rest of an oversized Ruby file', async () => {
  const rubyImport = 'import "billing"';
  const source = `${rubyImport}\nclass BillingExporter\nend\n${'# Padding\n'.repeat(10_000)}export_billing()\n`;
  const result = await new GenericAnalyzer().analyze('/virtual/billing.rb', source);

  expect(result.metadata).not.toHaveProperty('treeSitterGrammar');
  expect(
    result.chunks.find(({ metadata }) => metadata.componentName === 'BillingExporter')
  ).toMatchObject({
    componentType: 'class',
    tags: ['class'],
    metadata: {
      componentName: 'BillingExporter',
      componentType: 'class',
      importSection: rubyImport
    }
  });
  expectSourceCoverage(source, result.chunks);
});

it('finds the filtered function and the top-level registration in the keyword index', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cbc-large-search-'));
  try {
    const filePath = path.join(root, 'large-client.js');
    await writeFile(filePath, lineLimitedSource);
    analyzerRegistry.register(new GenericAnalyzer());
    await new CodebaseIndexer({ rootPath: root, config: { skipEmbedding: true } }).index();

    const searcher = new CodebaseSearcher(root);
    const filtered = await searcher.search(functionName, 5, { componentType: 'function' });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({ filePath, componentType: 'function' });
    expect(filtered[0].startLine).toBeLessThanOrEqual(2);
    expect(filtered[0].endLine).toBeGreaterThanOrEqual(2);

    const topLevel = await searcher.search(registration, 5);
    expect(topLevel).toHaveLength(1);
    expect(topLevel[0]).toMatchObject({ filePath, endLine: lineLimitedSource.split('\n').length });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
