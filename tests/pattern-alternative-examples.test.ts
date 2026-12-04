import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { AngularAnalyzer } from '../src/analyzers/angular/index.js';
import { analyzerRegistry } from '../src/core/analyzer-registry.js';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { resolveProjectPaths } from '../src/project-state.js';
import { handle as searchCodebase } from '../src/tools/search-codebase.js';
import type { SearchResponse } from '../src/tools/types.js';
import type { IntelligenceData } from '../src/types/index.js';
import * as gitDates from '../src/utils/git-dates.js';
import { rmWithRetries } from './test-helpers.js';

it('reports a declining Angular alternative backed by its indexed canonical example', async () => {
  if (!analyzerRegistry.get('angular')) analyzerRegistry.register(new AngularAnalyzer());
  const rootPath = await mkdtemp(path.join(os.tmpdir(), 'cbc-alternative-patterns-'));
  const directory = 'apps/web/src/app/core';
  const alternativeFile = `${directory}/session.service.ts`;
  const alternativeSnippet = 'constructor(private http: HttpClient) {}';
  const commitDates = vi.spyOn(gitDates, 'getFileCommitDates').mockResolvedValueOnce(
    new Map([
      [`${directory}/auth.service.ts`, new Date()],
      [`${directory}/account.service.ts`, new Date()],
      [alternativeFile, new Date('2000-01-01T00:00:00Z')]
    ])
  );

  try {
    await writeFile(
      path.join(rootPath, 'package.json'),
      JSON.stringify({ dependencies: { '@angular/core': '^17.0.0' } })
    );
    await mkdir(path.join(rootPath, directory), { recursive: true });
    for (const [service, injection] of [
      ['auth', 'private readonly http = inject(HttpClient);'],
      ['account', 'private readonly http = inject(HttpClient);'],
      ['session', alternativeSnippet]
    ]) {
      await writeFile(
        path.join(rootPath, directory, `${service}.service.ts`),
        [
          "import { Injectable, inject } from '@angular/core';",
          "import { HttpClient } from '@angular/common/http';",
          "@Injectable({ providedIn: 'root' })",
          `export class ${service[0].toUpperCase()}${service.slice(1)}Service {`,
          `  ${injection}`,
          '}'
        ].join('\n')
      );
    }

    await new CodebaseIndexer({ rootPath, config: { skipEmbedding: true } }).index();

    const paths = await resolveProjectPaths(rootPath);
    const response = await searchCodebase(
      { query: 'HttpClient', intent: 'edit' },
      { rootPath, paths, indexState: { status: 'ready' }, performIndexing: vi.fn() }
    );
    const payload = JSON.parse(response.content?.[0]?.text ?? '{}') as SearchResponse;
    expect(payload.preflight?.patterns?.do).toContain('inject() function');
    expect(payload.preflight?.patterns?.avoid ?? []).toContain('Constructor injection (declining)');

    const intelligence = JSON.parse(await readFile(paths.intelligence, 'utf8')) as IntelligenceData;
    expect(intelligence.patterns?.dependencyInjection?.alsoDetected).toMatchObject([
      {
        name: 'Constructor injection',
        frequency: '33%',
        canonicalExample: {
          file: alternativeFile,
          snippet: expect.stringContaining(alternativeSnippet)
        }
      }
    ]);
  } finally {
    commitDates.mockRestore();
    await rmWithRetries(rootPath);
  }
});
