import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  CODEBASE_CONTEXT_DIRNAME,
  INDEX_FORMAT_VERSION,
  INDEX_META_FILENAME,
  INDEX_META_VERSION,
  KEYWORD_INDEX_FILENAME,
  MANIFEST_FILENAME
} from '../src/constants/codebase-context.js';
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

    const context = path.join(root, CODEBASE_CONTEXT_DIRNAME);
    await mkdir(context);
    const header = { buildId: 'jsx-refs', formatVersion: INDEX_FORMAT_VERSION };
    const generatedAt = new Date().toISOString();
    await Promise.all([
      writeFile(
        path.join(context, INDEX_META_FILENAME),
        JSON.stringify({
          ...header,
          metaVersion: INDEX_META_VERSION,
          generatedAt,
          toolVersion: 'test',
          artifacts: {
            keywordIndex: { path: KEYWORD_INDEX_FILENAME },
            vectorDb: { path: 'index', provider: 'test' },
            manifest: { path: MANIFEST_FILENAME }
          }
        })
      ),
      writeFile(
        path.join(context, KEYWORD_INDEX_FILENAME),
        JSON.stringify({
          header,
          chunks: [{ relativePath: sourcePath }]
        })
      ),
      writeFile(
        path.join(context, MANIFEST_FILENAME),
        JSON.stringify({
          version: 1,
          generatedAt,
          header,
          files: { [sourcePath]: 'a'.repeat(16) }
        })
      )
    ]);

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
