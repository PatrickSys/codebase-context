import { expect, it } from 'vitest';
import { extractQueryPathTokens } from '../src/core/search.js';

it('keeps the directory qualifiers of a native Windows path in a search query', () => {
  expect(extractQueryPathTokens(String.raw`explain src\client\settings.ts`)).toEqual([
    'src/client/settings.ts'
  ]);
});
