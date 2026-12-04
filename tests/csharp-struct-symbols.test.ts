import { expect, it } from 'vitest';
import { GenericAnalyzer } from '../src/analyzers/generic/index';

it('keeps a C# struct method under its declaring type', async () => {
  const source = ['public struct Counter {', '  public int Read() => 0;', '}'].join('\n');

  const result = await new GenericAnalyzer().analyze('Counter.cs', source, {
    includeScopePrefix: false
  });

  expect(
    result.chunks.find((chunk) => chunk.metadata.symbolName === 'Read')?.metadata
  ).toMatchObject({ symbolPath: ['Counter', 'Read'], parentSymbol: 'Counter' });
});
