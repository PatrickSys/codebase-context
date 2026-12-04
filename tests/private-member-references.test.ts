import { expect, it } from 'vitest';
import { findIdentifierOccurrences } from '../src/utils/tree-sitter.js';

it.each(['javascript', 'typescript'])(
  'finds exact private member references in %s',
  async (language) => {
    const source = [
      'class Reader {',
      '  #load() {}',
      '  load() {}',
      '  run() { this.#load?.(); }',
      '  label() { return "#load"; }',
      '}'
    ].join('\n');

    const occurrences = await findIdentifierOccurrences(source, language, '#load');
    expect(occurrences?.map(({ line }) => line)).toEqual([2, 4]);
  }
);
