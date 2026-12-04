import { expect, it } from 'vitest';
import { findIdentifierOccurrences } from '../src/utils/tree-sitter.js';

it('finds references in template expressions while excluding literal text', async () => {
  const source = [
    'const user = "Ada";',
    'const label = `user: ${user}`;',
    'const nested = `${`${user}`}`;',
    'const text = `user ${"user"}`;'
  ].join('\n');

  const occurrences = await findIdentifierOccurrences(source, 'typescript', 'user');
  expect(occurrences?.map(({ line }) => line)).toEqual([1, 2, 3]);
});
