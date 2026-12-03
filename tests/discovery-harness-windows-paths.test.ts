import { expect, it, vi } from 'vitest';
import { evaluateDiscoveryFixture } from '../src/eval/discovery-harness.js';

vi.mock('../src/tools/search-codebase.js', () => ({
  handle: async () => ({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          status: 'success',
          searchQuality: { status: 'ok' },
          results: [{ file: 'C:\\work\\spotify\\src\\player-api.ts:10-18' }]
        })
      }
    ]
  })
}));

it('ranks a search result whose absolute path contains a Windows drive letter', async () => {
  const summary = await evaluateDiscoveryFixture({
    rootPath: 'C:\\work\\spotify',
    fixture: {
      tasks: [
        {
          id: 'as-search-01',
          title: 'Target the playback API entrypoint',
          job: 'search',
          surface: 'search_codebase',
          prompt: 'skip to next song',
          args: { query: 'skip to next song', limit: 5 },
          expectedSignals: ['results', 'searchQuality'],
          expectedFilePatterns: ['player-api', 'player/api']
        }
      ]
    }
  });

  expect(summary.averageFirstRelevantHit).toBe(1);
});
