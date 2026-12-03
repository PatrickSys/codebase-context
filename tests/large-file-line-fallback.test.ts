import { expect, it } from 'vitest';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';

it('retains top-level source when the file exceeds the AST chunking size limit', async () => {
  const declaration = 'function tiny() {}';
  const registration = `registerLongPayload("${'x'.repeat(500_000)}");`;
  const source = `${declaration}\n${registration}`;

  const result = await new GenericAnalyzer().analyze('/virtual/payload.js', source, {
    includeScopePrefix: false
  });

  expect(result.components.map(({ name }) => name)).toContain('tiny');
  expect(result.chunks.map(({ content }) => content).join('\n') === source).toBe(true);
  expect(result.metadata.chunkStrategy).toBe('line-or-component');
});
