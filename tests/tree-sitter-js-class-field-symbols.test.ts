import { expect, it } from 'vitest';
import { extractTreeSitterSymbols } from '../src/utils/tree-sitter.js';

it('retains a JavaScript arrow field as the static owner of its nested helper', async () => {
  const source = [
    'class Service {',
    '  run = () => { const helper = () => 1; return helper(); };',
    '}'
  ].join('\n');

  const parsed = await extractTreeSitterSymbols(source, 'javascript');
  expect(parsed?.symbols.map(({ symbolPath }) => symbolPath)).toEqual([
    ['Service'],
    ['Service', 'run'],
    ['Service', 'run', 'helper']
  ]);
});
