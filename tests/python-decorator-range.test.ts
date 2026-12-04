import { expect, it } from 'vitest';
import { GenericAnalyzer } from '../src/analyzers/generic/index';

it('keeps a Python method decorator in the method chunk and uses the def signature', async () => {
  const declaration = [
    '@lru_cache(maxsize=32)',
    '    def load(self, item_id) -> int:',
    '        return item_id'
  ].join('\n');
  const source = `from functools import lru_cache\n\nclass Catalog:\n    ${declaration}`;

  const result = await new GenericAnalyzer().analyze('/virtual/catalog.py', source);

  expect(result.chunks.find((chunk) => chunk.metadata.symbolName === 'load')).toMatchObject({
    startLine: 4,
    endLine: 6,
    content: `// Catalog > load :: (self, item_id)\n${declaration}`
  });
});
