const TESTING_QUERY_TERMS = [
  'test',
  'tests',
  'testing',
  'unit',
  'integration',
  'spec',
  'jest',
  'testbed',
  'mock',
  'mocks',
  'mocking',
  'spy',
  'spyon',
  'coverage',
  'e2e',
  'playwright',
  'cypress',
  'vitest',
  'jasmine',
  'pytest',
  'unittest',
  'conftest'
] as const;

const TESTING_PATTERN_CATEGORIES = new Set([
  'unitTestFramework',
  'testingFramework',
  'testMocking',
  'testUtility',
  'e2eFramework'
]);

const TESTING_QUERY_REGEX = new RegExp(`\\b(${TESTING_QUERY_TERMS.join('|')})\\b`, 'i');
// Python and Go test names, which the word list above does not match.
const UNDERSCORE_TEST_NAME_REGEX = /\b(test_\w+|\w+_test)\b/i;
const GO_TEST_NAME_REGEX = /\bTest[A-Z]\w*/;

export function isTestingRelatedQuery(query: string): boolean {
  if (!query || !query.trim()) return false;
  return (
    TESTING_QUERY_REGEX.test(query) ||
    UNDERSCORE_TEST_NAME_REGEX.test(query) ||
    GO_TEST_NAME_REGEX.test(query)
  );
}

export function shouldIncludePatternConflictCategory(category: string, query: string): boolean {
  if (!TESTING_PATTERN_CATEGORIES.has(category)) return true;
  return isTestingRelatedQuery(query);
}
