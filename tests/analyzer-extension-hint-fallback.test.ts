import { expect, it } from 'vitest';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';
import { AnalyzerRegistry } from '../src/core/analyzer-registry.js';

it('analyzes an explicitly included extension without a preferred analyzer', async () => {
  const registry = new AnalyzerRegistry();
  registry.register(new GenericAnalyzer());
  const source = 'export const widget = 1;\n';

  const result = await registry.analyzeFile('widget.sfc', source, {
    extraFileExtensions: ['sfc']
  });

  expect(result?.chunks.map((chunk) => chunk.content) ?? []).toContain(source);
});
