import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { findSymbolReferences } from '../src/core/symbol-references.js';

it('counts JSX identifiers without counting JSX text, comments, or quoted attributes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cbc-jsx-refs-'));
  try {
    const sourcePath = 'view.jsx';
    const source = [
      'export function Panel() { return null; }',
      'export const view = (',
      '  <section title="Panel">',
      '    {/* Panel is the component below */}',
      '    <Panel />',
      '    <p>Panel</p>',
      '  </section>',
      ');'
    ].join('\n');
    await writeFile(path.join(root, sourcePath), source);

    await new CodebaseIndexer({
      rootPath: root,
      config: { skipEmbedding: true },
      projectOptions: { preferredAnalyzer: 'generic' }
    }).index();

    const result = await findSymbolReferences(root, 'Panel');
    expect(result).toMatchObject({ status: 'success', usageCount: 2, confidence: 'syntactic' });
    if (result.status === 'success') {
      expect(result.usages.map(({ file, line }) => [file, line])).toEqual([
        [sourcePath, 1],
        [sourcePath, 5]
      ]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
