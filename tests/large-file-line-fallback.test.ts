import { expect, it } from 'vitest';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';

const declaration = 'function tiny() {}';

it.each([
  {
    limit: 'byte',
    filePath: '/virtual/payload.js',
    // Keep the registration beyond the five lines of component context.
    source: `${declaration}\n${'preparePayload();\n'.repeat(6)}registerLongPayload("${'x'.repeat(500_000)}");`
  },
  {
    limit: 'line',
    filePath: '/virtual/many-lines.js',
    source: `${declaration}\n${'// Padding\n'.repeat(10_000)}preparePayload();\nregisterPayload();`
  }
])(
  'retains all source lines when the file exceeds the AST chunking $limit limit',
  async ({ filePath, source }) => {
    const result = await new GenericAnalyzer().analyze(filePath, source, {
      includeScopePrefix: false
    });

    expect(result.components.map(({ name }) => name)).toContain('tiny');
    const chunkedSource = result.chunks.map(({ content }) => content).join('\n');
    expect(chunkedSource === source, 'chunks should reconstruct the full source').toBe(true);
    expect(result.metadata.chunkStrategy).toBe('line-or-component');
    expect(result.metadata).not.toHaveProperty('symbolAware');
    for (const chunk of result.chunks) {
      expect(chunk.metadata).not.toHaveProperty('symbolAware');
    }
  }
);
