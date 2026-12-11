import { resolveIndexArtifact } from '../src/core/index-generation.js';
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import Fuse from 'fuse.js';
import type { CodeChunk, SearchFilters } from '../src/types/index.js';
import { CodebaseSearcher } from '../src/core/search.js';
import { assessSearchQuality } from '../src/core/search-quality.js';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { analyzerRegistry } from '../src/core/analyzer-registry.js';
import { createChunksFromCode } from '../src/utils/chunking.js';
import { InternalFileGraph } from '../src/utils/usage-tracker.js';
import {
  InternalSourceResolver,
  loadTsconfigCompilerOptions
} from '../src/utils/internal-source-resolver.js';
import {
  CODEBASE_CONTEXT_DIRNAME,
  INTELLIGENCE_FILENAME,
  MANIFEST_FILENAME
} from '../src/constants/codebase-context.js';
import { asSearcherTestHarness, materializeSourceSnapshot } from './helpers/source-snapshot.js';

function chunk(filePath: string, content: string, symbolName?: string): CodeChunk {
  return {
    id: filePath,
    content,
    filePath,
    relativePath: filePath,
    startLine: 1,
    endLine: content.split('\n').length,
    language: 'typescript',
    framework: 'generic',
    componentType: 'module',
    dependencies: [],
    imports: [],
    exports: [],
    tags: [],
    metadata: symbolName ? { symbolName, componentName: symbolName } : {}
  };
}

async function searchFixture(chunks: CodeChunk[], withImportGraph = false) {
  const snapshot = await materializeSourceSnapshot(chunks, 'cbc-model-free-query-');
  const searcher = new CodebaseSearcher(snapshot.rootPath);
  const harness = asSearcherTestHarness(searcher) as ReturnType<typeof asSearcherTestHarness> & {
    chunks: CodeChunk[];
    loadPatternIntelligence: () => Promise<void>;
    semanticSearch: (
      query: string,
      limit: number,
      filters?: SearchFilters
    ) => Promise<Array<{ chunk: CodeChunk; score: number }>>;
  };
  harness.initialized = true;
  harness.sourceManifest = snapshot.manifest;
  harness.chunks = chunks;
  harness.embeddingProvider = null;
  harness.storageProvider = null;
  harness.fuseIndex = new Fuse(chunks, {
    keys: [
      { name: 'content', weight: 0.4 },
      { name: 'metadata.componentName', weight: 0.25 },
      { name: 'filePath', weight: 0.15 },
      { name: 'relativePath', weight: 0.15 },
      { name: 'componentType', weight: 0.15 },
      { name: 'layer', weight: 0.1 },
      { name: 'tags', weight: 0.15 }
    ],
    includeScore: true,
    threshold: 0.4,
    useExtendedSearch: true,
    ignoreLocation: true
  });
  // Use the same analyzer, resolver and graph serializer as indexing. Text in
  // comments/strings and unproven chunk.imports must not become graph edges.
  const graph = new InternalFileGraph(snapshot.rootPath);
  const reloadGraph = async (data: ReturnType<InternalFileGraph['toJSON']>) => {
    await fs.writeFile(
      await resolveIndexArtifact(snapshot.rootPath, INTELLIGENCE_FILENAME),
      JSON.stringify({ internalFileGraph: data })
    );
    await harness.loadPatternIntelligence();
  };
  if (withImportGraph) {
    const files = [...new Set(chunks.map((item) => item.filePath))];
    const resolver = await InternalSourceResolver.create(snapshot.rootPath, files, {
      compilerOptions: {
        ...loadTsconfigCompilerOptions(snapshot.rootPath),
        resolveJsonModule: true
      }
    });
    const analyzer = new GenericAnalyzer();
    for (const file of files.filter((file) => file.endsWith('.ts'))) {
      const content = await fs.readFile(file, 'utf8');
      const analysis = await analyzer.analyze(file, content);
      for (const imported of analysis.imports) {
        const target = await resolver.resolve(file, imported.source);
        if (target.status !== 'resolved' || !target.path) continue;
        graph.trackImport(file, target.path, imported.line, imported.imports, {
          kind: 'import',
          specifier: imported.source,
          sourceFingerprint: createHash('sha256').update(content).digest('hex'),
          targetFingerprint: createHash('sha256')
            .update(await fs.readFile(target.path))
            .digest('hex')
        });
      }
    }
    await reloadGraph(graph.toJSON());
  }
  const search = (query: string, filters?: SearchFilters) =>
    searcher.search(query, 5, filters, {
      useSemanticSearch: false,
      enableQueryExpansion: false,
      enableLowConfidenceRescue: false,
      enableReranker: false
    });
  const searchWithSemantic = (query: string) =>
    searcher.search(query, 5, undefined, {
      useSemanticSearch: true,
      useKeywordSearch: true,
      enableQueryExpansion: false,
      enableLowConfidenceRescue: false,
      enableReranker: false
    });
  return {
    rootPath: snapshot.rootPath,
    search,
    searchWithSemantic,
    searcher: harness,
    graph: graph.toJSON(),
    reloadGraph,
    cleanup: snapshot.cleanup
  };
}

describe('model-free query fallback', () => {
  it.each(['ParcelApiClient', 'parcelapiclient', 'Where is ParcelApiClient retry policy?'])(
    'keeps an exact declared class ahead of a same-suffix consumer for %s',
    async (query) => {
      const declaration = chunk(
        'src/parcels.ts',
        'export class ParcelApiClient { retryPolicy = "bounded"; }'
      );
      declaration.componentType = 'unknown';
      declaration.metadata = { componentName: 'ParcelApiClient' };
      const consumer = chunk(
        'src/ParcelApiClient-consumer.ts',
        'export class CachedParcelApiClient { client: ParcelApiClient; retryPolicy = "cached"; }'
      );
      consumer.metadata = { componentName: 'CachedParcelApiClient' };
      consumer.componentType = 'service';
      consumer.layer = 'business';
      const fixture = await searchFixture([consumer, declaration]);
      try {
        const results = await fixture.search(query);
        expect(results[0]?.filePath).toContain('parcels.ts');
        const exact = await fixture.search('ParcelApiClient');
        expect(assessSearchQuality('ParcelApiClient', exact).status).toBe('ok');
        expect(await fixture.search('QuantumPineappleService')).toEqual([]);
      } finally {
        await fixture.cleanup();
      }
    }
  );

  it('keeps a re-export mention below its indexed declaration for an exact class query', async () => {
    const declaration = chunk(
      'src/parcels.ts',
      'export class ParcelApiClient { retryPolicy = "bounded"; }'
    );
    declaration.metadata = { componentName: 'ParcelApiClient' };
    declaration.componentType = 'unknown';
    const barrel = chunk(
      'src/ParcelApiClient.ts',
      'export { ParcelApiClient } from "./parcels.js";'
    );
    barrel.exports = ['ParcelApiClient'];
    barrel.componentType = 'service';
    barrel.layer = 'business';
    const fixture = await searchFixture([barrel, declaration]);
    try {
      expect((await fixture.search('ParcelApiClient'))[0]?.filePath).toContain('parcels.ts');
    } finally {
      await fixture.cleanup();
    }
  });

  it('retrieves an inflected action in a source declaration ahead of incidental configuration words', async () => {
    const fixture = await searchFixture([
      chunk(
        'src/order-batch.ts',
        'export function batchOrders(orders: string[]) { return orders.map(order => [order]); }',
        'batchOrders'
      ),
      chunk(
        'jest.config.ts',
        'export default { displayName: "orders", coverageDirectory: "coverage/order-processing" };'
      )
    ]);
    try {
      const results = await fixture.search('How are orders batched for processing?');
      expect(results[0]?.filePath).toContain('order-batch.ts');
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses the same identifier boundaries for natural questions and Python snake_case source', async () => {
    const implementation = chunk(
      'billing/archive.py',
      'def archive_invoices(records):\n    return [record for record in records if record.paid]',
      'archive_invoices'
    );
    implementation.language = 'python';
    const fixture = await searchFixture([
      implementation,
      chunk('src/invoice.ts', 'export const invoices = [];')
    ]);
    try {
      const results = await fixture.search('Where are invoices archived before deletion?', {
        language: 'python'
      });
      expect(results[0]?.filePath).toContain('archive.py');
      expect(await fixture.search('Where are photons archived before teleportation?')).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not let fuzzy full-question configuration hits hide grounded declaration evidence', async () => {
    const fixture = await searchFixture([
      chunk(
        'src/channel.ts',
        'export function setAudioVolume(volume: number) { return volume; }',
        'setAudioVolume'
      ),
      chunk(
        'tsconfig.json',
        '{ "compilerOptions": { "allowJs": true }, "adjust": "auditor", "volume": "logs" }'
      )
    ]);
    try {
      const results = await fixture.search('adjust audio volume');
      expect(results[0]?.filePath).toContain('channel.ts');
      const exact = await fixture.search('setAudioVolume');
      expect(exact[0]?.filePath).toContain('channel.ts');
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not count inflections of one clue as independent corroboration', async () => {
    const fixture = await searchFixture([
      chunk('src/archive.ts', 'export function archive() { return true; }', 'archive'),
      chunk('src/organization.ts', 'export const organization = "archive";')
    ]);
    try {
      expect(await fixture.search('Where are archives archived holographically?')).toEqual([]);
      expect(await fixture.search('Where are organic organs archived?')).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps concrete declaration relevance above unrelated component and layer labels', async () => {
    const declaration = chunk(
      'src/budget.ts',
      'export function calculateRetryBudget() { return 3; }',
      'calculateRetryBudget'
    );
    declaration.componentType = 'unknown';
    const mention = chunk(
      'src/controller.ts',
      'export class Controller { label = "retry budget"; }',
      'Controller'
    );
    mention.componentType = 'service';
    mention.layer = 'business';
    const fixture = await searchFixture([mention, declaration]);
    try {
      expect((await fixture.search('How is the retry budget calculated?'))[0]?.filePath).toContain(
        'budget.ts'
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    {
      file: 'jobs/batch.ts',
      source:
        'export function batchOrders(orders: string[]) { return orders.map(order => [order]); }',
      query: 'How are orders batched for processing?',
      exact: 'batchOrders'
    },
    {
      file: 'billing/archive.py',
      source:
        'def archive_invoices(records):\n    return [record for record in records if record.paid]',
      query: 'Where are invoices archived before deletion?',
      exact: 'archive_invoices'
    }
  ])('retrieves real GenericAnalyzer chunks for $file', async ({ file, source, query, exact }) => {
    const analyzer = new GenericAnalyzer();
    const analysis = await analyzer.analyze(path.resolve(file), `${source}\n`, {
      includeScopePrefix: false
    });
    for (const item of analysis.chunks) {
      item.relativePath = file;
      item.filePath = file;
    }
    expect(analysis.chunks.length).toBeGreaterThan(0);
    const fixture = await searchFixture(analysis.chunks);
    try {
      expect((await fixture.search(query))[0]?.filePath).toContain(path.basename(file));
      expect((await fixture.search(exact))[0]?.filePath).toContain(path.basename(file));
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses default model-free indexing and search for inflected TypeScript and Python questions', async () => {
    const sources = [
      chunk(
        'jobs/batch.ts',
        'export function batchOrders(orders: string[]) { return orders.map(order => [order]); }'
      ),
      chunk(
        'billing/archive.py',
        'def archive_invoices(records):\n    return [record for record in records if record.paid]'
      )
    ];
    const snapshot = await materializeSourceSnapshot(sources, 'cbc-model-free-indexed-');
    analyzerRegistry.register(new GenericAnalyzer());
    try {
      // The helper's manifest supports in-memory tests; this case starts from
      // ordinary unindexed source and lets the real indexer own all artifacts.
      await fs.unlink(await resolveIndexArtifact(snapshot.rootPath, MANIFEST_FILENAME));
      await fs.rmdir(path.join(snapshot.rootPath, CODEBASE_CONTEXT_DIRNAME));
      const indexer = new CodebaseIndexer({ rootPath: snapshot.rootPath });
      await indexer.index();
      const searcher = new CodebaseSearcher(snapshot.rootPath);
      const typescript = await searcher.search('How are orders batched for processing?');
      const python = await searcher.search('Where are invoices archived before deletion?');
      expect(typescript[0]?.filePath).toContain('batch.ts');
      expect(python[0]?.filePath).toContain('archive.py');
      expect((await searcher.search('batchOrders'))[0]?.filePath).toContain('batch.ts');
      expect((await searcher.search('archive_invoices'))[0]?.filePath).toContain('archive.py');
    } finally {
      await snapshot.cleanup();
    }
  });

  it('replenishes a saturated rescue evidence window after one source with many chunks changes', async () => {
    const stale = Array.from({ length: 800 }, (_, index) => ({
      ...chunk('src/billing.ts', 'export const billing = { invoice: true, refund: true };'),
      id: `billing-${index}`
    }));
    const support = chunk(
      'src/support.ts',
      'export const support = { invoice: true, refund: true };'
    );
    const fixture = await searchFixture([...stale, support]);
    try {
      await fs.writeFile(stale[0].filePath, 'export const changed = true;\n');
      const matches = await fixture.search('billing invoice refund scheduling');
      expect(matches.map((result) => path.basename(result.filePath))).toEqual(['support.ts']);
      expect(matches[0].snippet).toContain('support');
    } finally {
      await fixture.cleanup();
    }
  });

  it('recovers separate source and policy files without requiring a manually written OR query', async () => {
    const fixture = await searchFixture(
      [
        chunk(
          'src/target.ts',
          'import { REQUIRED_POLICY } from "./policy.js";\nexport function resolvePilotPolicy(kind: string) { return kind + REQUIRED_POLICY; }',
          'resolvePilotPolicy'
        ),
        chunk('src/policy.ts', 'export const REQUIRED_POLICY = "review-before-deploy";')
      ],
      true
    );
    try {
      const results = await fixture.search('resolvePilotPolicy review-before-deploy');
      expect(results.map((result) => result.filePath.split(/[\\/]/).pop())).toEqual(
        expect.arrayContaining(['target.ts', 'policy.ts'])
      );
      const explicitOr = await fixture.search('resolvePilotPolicy | review-before-deploy');
      expect(explicitOr.map((result) => result.filePath.split(/[\\/]/).pop())).toEqual(
        expect.arrayContaining(['target.ts', 'policy.ts'])
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('finds an implementation from an ordinary negative-limit suggestion question', async () => {
    const fixture = await searchFixture([
      chunk(
        'packages/nx/src/utils/string-similarity.ts',
        'Returns up to limit candidates. Candidates not similar enough to input are excluded from suggestions.\nexport function findClosestMatches(input: string, candidates: string[], limit = 3) { return candidates.slice(0, limit); }',
        'findClosestMatches'
      ),
      chunk('packages/nx/src/utils/worker-limit.ts', 'export const workerLimit = 100;'),
      chunk(
        'packages/nx/src/utils/catalog-helper.ts',
        'export function formatSuggestions() { return "suggestions"; }'
      )
    ]);
    try {
      const results = await fixture.search(
        'Why do negative limits still yield multiple Nx typo suggestions?'
      );
      expect(results[0]?.filePath).toContain('string-similarity.ts');
      expect(
        assessSearchQuality(
          'Why do negative limits still yield multiple Nx typo suggestions?',
          results
        ).status
      ).toBe('low_confidence');
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not manufacture matches from irrelevant text or weaken exact symbol search', async () => {
    const fixture = await searchFixture([
      chunk(
        'src/session.ts',
        'export function authenticateUser() { return "token"; }',
        'authenticateUser'
      ),
      chunk('src/policy.ts', 'export const SESSION_POLICY = "login-required";')
    ]);
    try {
      expect(await fixture.search('holographic pineapple zebra quantum')).toEqual([]);
      const exact = await fixture.search('authenticateUser');
      expect(exact[0]?.filePath).toContain('session.ts');
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not promote unrelated single-term hits into a cross-file answer', async () => {
    const fixture = await searchFixture([
      chunk('src/green.ts', 'export const hydroponics = 1;'),
      chunk('src/red.ts', 'export const transcendence = 1;')
    ]);
    try {
      expect(await fixture.search('hydroponics transcendence')).toEqual([]);
      expect(await fixture.search('hydroponics transcendence', { language: 'python' })).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('respects filters when the fallback has enough supporting words', async () => {
    const fixture = await searchFixture([
      chunk('src/policy.ts', 'export const deploymentPolicy = "review before deploy";')
    ]);
    try {
      expect(await fixture.search('review deploy', { language: 'python' })).toEqual([]);
      expect((await fixture.search('review deploy')).at(0)?.filePath).toContain('policy.ts');
    } finally {
      await fixture.cleanup();
    }
  });

  it('combines evidence from separate chunks in one source file without repeating that file', async () => {
    const first = chunk('src/combined.ts', 'export const hydroponics = true;');
    first.id = 'combined-first';
    const second = chunk('src/combined.ts', 'export const transcendence = true;');
    second.id = 'combined-second';
    second.startLine = 2;
    second.endLine = 2;
    const fixture = await searchFixture([first, second]);
    try {
      const results = await fixture.search('hydroponics transcendence');
      expect(results).toHaveLength(1);
      expect(results[0].filePath).toContain('combined.ts');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects an exact symbol when all the other substantive query terms are unsupported', async () => {
    const fixture = await searchFixture([
      chunk(
        'src/auth.ts',
        'export function authenticateUser() { return true; }',
        'authenticateUser'
      )
    ]);
    try {
      expect(await fixture.search('authenticateUser holographic pineapple zebra quantum')).toEqual(
        []
      );
      expect((await fixture.search('authenticateUser'))[0]?.filePath).toContain('auth.ts');
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not corroborate an exact symbol using evidence from an unrelated file', async () => {
    const fixture = await searchFixture([
      chunk(
        'src/auth.ts',
        'export function authenticateUser() { return true; }',
        'authenticateUser'
      ),
      chunk('src/billing.ts', 'export const billing = { invoice: "paid", refund: "pending" };')
    ]);
    try {
      const matches = await fixture.search('authenticateUser billing invoice refund');
      expect(matches.map((result) => result.filePath.split(/[\\/]/).pop())).toEqual(['billing.ts']);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not treat a longer indexed symbol as an exact query symbol anchor', async () => {
    const fixture = await searchFixture(
      [
        chunk(
          'src/auth.ts',
          'import "./billing.js";\nexport function authenticateUserAdmin() { return true; }',
          'authenticateUserAdmin'
        ),
        chunk('src/billing.ts', 'export const billing = { invoice: "paid", refund: "pending" };')
      ],
      true
    );
    try {
      const matches = await fixture.search('authenticateUser billing invoice refund');
      expect(matches.map((result) => path.basename(result.filePath))).toEqual(['billing.ts']);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not use a comment-only symbol mention as an exact import anchor', async () => {
    const fixture = await searchFixture(
      [
        chunk('src/auth.ts', 'import "./billing.js";\n// authenticateUser was renamed last year.'),
        chunk('src/billing.ts', 'export const billing = { invoice: "paid", refund: "pending" };')
      ],
      true
    );
    try {
      const matches = await fixture.search('authenticateUser billing invoice refund');
      expect(matches.map((result) => path.basename(result.filePath))).toEqual(['billing.ts']);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    '// import "./billing.js";',
    '/* import "./billing.js"; */',
    'const example = \'import "./billing.js";\';',
    'const example = `import "./billing.js";`;',
    'const example = \'import("./billing.js")\';',
    'const example = \'require("./billing.js")\';',
    'const example = \'from "./billing.js"\';'
  ])('does not use fake import text as cross-file evidence: %s', async (fakeImport) => {
    const auth = chunk(
      'src/auth.ts',
      `${fakeImport}\nexport function authenticateUser() { return true; }`,
      'authenticateUser'
    );
    auth.imports = ['./billing.js']; // Raw chunk metadata has no source proof either.
    const fixture = await searchFixture(
      [
        auth,
        chunk('src/billing.ts', 'export const billing = { invoice: "paid", refund: "pending" };')
      ],
      true
    );
    try {
      expect(fixture.graph.imports['src/auth.ts'] ?? []).toEqual([]);
      const matches = await fixture.search('authenticateUser billing invoice refund');
      expect(matches.map((result) => path.basename(result.filePath))).toEqual(['billing.ts']);
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed when a genuine import has no indexed graph proof', async () => {
    const fixture = await searchFixture([
      chunk(
        'src/auth.ts',
        'import "./billing.js";\nexport function authenticateUser() { return true; }',
        'authenticateUser'
      ),
      chunk('src/billing.ts', 'export const billing = { invoice: "paid", refund: "pending" };')
    ]);
    try {
      const matches = await fixture.search('authenticateUser billing invoice refund');
      expect(matches.map((result) => path.basename(result.filePath))).toEqual(['billing.ts']);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(['legacy', 'sourceFingerprint', 'targetFingerprint'] as const)(
    'fails closed for %s graph proof',
    async (invalidProof) => {
      const fixture = await searchFixture(
        [
          chunk(
            'src/auth.ts',
            'import "./billing.js";\nexport function authenticateUser() { return true; }',
            'authenticateUser'
          ),
          chunk('src/billing.ts', 'export const billing = { invoice: "paid", refund: "pending" };')
        ],
        true
      );
      try {
        const detail = fixture.graph.importDetails!['src/auth.ts']['src/billing.ts'];
        expect(detail.sources).toHaveLength(1);
        if (invalidProof === 'legacy') delete detail.sources;
        else detail.sources![0][invalidProof] = '0'.repeat(64);
        await fixture.reloadGraph(fixture.graph);
        const matches = await fixture.search('authenticateUser billing invoice refund');
        expect(matches.map((result) => path.basename(result.filePath))).toEqual(['billing.ts']);
      } finally {
        await fixture.cleanup();
      }
    }
  );

  it('does not conflate a resolved JSON import with a same-stem TypeScript file', async () => {
    const json = chunk('src/billing.json', '{}');
    json.language = 'json';
    const fixture = await searchFixture(
      [
        chunk(
          'src/auth.ts',
          'import "./billing.json";\nexport function authenticateUser() { return true; }',
          'authenticateUser'
        ),
        json,
        chunk('src/billing.ts', 'export const billing = { invoice: "paid", refund: "pending" };')
      ],
      true
    );
    try {
      expect(fixture.graph.imports['src/auth.ts']).toEqual(['src/billing.json']);
      const matches = await fixture.search('authenticateUser billing invoice refund', {
        language: 'typescript'
      });
      expect(matches.map((result) => path.basename(result.filePath))).toEqual(['billing.ts']);
    } finally {
      await fixture.cleanup();
    }
  });

  it('excludes an anchor when its only graph companion no longer matches the snapshot', async () => {
    const auth = chunk(
      'src/auth.ts',
      'import "./billing.js";\nexport function authenticateUser() { return true; }',
      'authenticateUser'
    );
    const billing = chunk(
      'src/billing.ts',
      'export const billing = { invoice: "paid", refund: "pending" };'
    );
    const fixture = await searchFixture([auth, billing], true);
    try {
      await fs.writeFile(billing.filePath, 'export const unrelated = true;');
      // Contract migration: drift must not become corruption or lend stale graph proof.
      expect(await fixture.search('authenticateUser billing invoice refund')).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('preserves a fresh semantic nominee while excluding its stale graph companion', async () => {
    const auth = chunk(
      'src/auth.ts',
      'import "./billing.js";\nexport function authenticateUser() { return true; }',
      'authenticateUser'
    );
    const billing = chunk(
      'src/billing.ts',
      'export const billing = { invoice: "paid", refund: "pending" };'
    );
    const fixture = await searchFixture([auth, billing], true);
    try {
      await fs.writeFile(billing.filePath, 'export const unrelated = true;');
      fixture.searcher.embeddingProvider = {};
      fixture.searcher.storageProvider = {};
      fixture.searcher.semanticSearch = async () => [{ chunk: auth, score: 0.9 }];

      const results = await fixture.searchWithSemantic('authenticateUser billing invoice refund');
      expect(results.map((result) => path.basename(result.filePath))).toEqual(['auth.ts']);
      expect(results[0].snippet).toContain('authenticateUser');
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not corroborate an anchor after alias configuration redirects its unchanged import', async () => {
    const fixture = await searchFixture([
      chunk(
        'src/auth.ts',
        'import "@billing";\nexport function authenticateUser() { return true; }',
        'authenticateUser'
      ),
      chunk('src/billing.ts', 'export const billing = { invoice: "paid", refund: "pending" };'),
      chunk('src/other.ts', 'export const unrelated = true;')
    ]);
    const configPath = path.join(fixture.rootPath, 'tsconfig.json');
    try {
      await fs.writeFile(
        configPath,
        JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@billing': ['src/billing.ts'] } }
        })
      );
      const authPath = path.join(fixture.rootPath, 'src/auth.ts');
      const billingPath = path.join(fixture.rootPath, 'src/billing.ts');
      const graph = new InternalFileGraph(fixture.rootPath);
      graph.trackImport(authPath, billingPath, 1, [], {
        kind: 'import',
        specifier: '@billing',
        sourceFingerprint: createHash('sha256')
          .update(await fs.readFile(authPath))
          .digest('hex'),
        targetFingerprint: createHash('sha256')
          .update(await fs.readFile(billingPath))
          .digest('hex')
      });
      await fixture.reloadGraph(graph.toJSON());
      expect(
        (await fixture.search('authenticateUser billing invoice refund'))
          .map((result) => path.basename(result.filePath))
          .sort()
      ).toEqual(['auth.ts', 'billing.ts']);
      await fs.writeFile(
        configPath,
        JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@billing': ['src/other.ts'] } }
        })
      );
      // Same endpoint bytes and same initialized searcher: resolution is a per-query witness.
      expect(
        (await fixture.search('authenticateUser billing invoice refund')).map((result) =>
          path.basename(result.filePath)
        )
      ).toEqual(['billing.ts']);
    } finally {
      await fixture.cleanup();
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'keeps case-distinct indexed import targets separate',
    async () => {
      const fixture = await searchFixture(
        [
          chunk(
            'src/auth.ts',
            'import "./Billing.js";\nexport function authenticateUser() { return true; }',
            'authenticateUser'
          ),
          chunk('src/Billing.ts', 'export const unrelated = true;'),
          chunk('src/billing.ts', 'export const billing = { invoice: "paid", refund: "pending" };')
        ],
        true
      );
      try {
        expect(fixture.graph.imports['src/auth.ts']).toEqual(['src/Billing.ts']);
        const matches = await fixture.search('authenticateUser billing invoice refund');
        expect(matches.map((result) => path.basename(result.filePath))).toEqual(['billing.ts']);
      } finally {
        await fixture.cleanup();
      }
    }
  );

  it('does not turn generic TypeScript syntax words into a confident match', async () => {
    const fixture = await searchFixture([
      chunk('src/unconnected.ts', 'export function unconnected() { return 1; }')
    ]);
    try {
      expect(await fixture.search('configure function return on thing')).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('applies a language filter before the bounded rescue-candidate cutoff', async () => {
    const decoys = Array.from({ length: 1051 }, (_, index) => {
      const item = chunk(`src/noise-${index}.py`, 'system error algorithm');
      item.language = 'python';
      return item;
    });
    const target = chunk('src/algorithm.ts', 'export const algorithm = "cohesion";');
    const fixture = await searchFixture([...decoys, target]);
    try {
      const matches = await fixture.search('system error algorithm cohesion', {
        language: 'typescript'
      });
      expect(matches[0]?.filePath).toContain('algorithm.ts');
      expect(matches).toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  });
});

function lineChunk(
  filePath: string,
  line: number,
  content: string,
  symbolName?: string
): CodeChunk {
  const item = chunk(filePath, content, symbolName);
  item.id = `${filePath}:${line}`;
  item.startLine = line;
  item.endLine = line + content.split('\n').length - 1;
  return item;
}

const basenames = (results: Array<{ filePath: string }>) =>
  results.map((result) => path.basename(result.filePath));

describe('identifier anchors in lexical rescue', () => {
  describe('rescue admission', () => {
    it('admits a file whose only identifier evidence is a SCREAMING_SNAKE literal plus one natural clue', async () => {
      const fixture = await searchFixture([
        lineChunk(
          'src/settings.ts',
          1,
          'export const limit = process.env.WIDGET_RETRY_LIMIT ?? "3";'
        ),
        lineChunk('src/settings.ts', 2, 'export const note = "throttling is unrelated here";'),
        // Distractor: the natural clue alone is one clue, not two.
        lineChunk('src/unrelated.ts', 1, 'export const note = "throttling elsewhere";')
      ]);
      try {
        const results = await fixture.search('How is WIDGET_RETRY_LIMIT combined with throttling?');
        expect(basenames(results)).toEqual(['settings.ts']);
      } finally {
        await fixture.cleanup();
      }
    });

    it('treats an undeclared snake_case name in Python source the same way', async () => {
      const first = lineChunk(
        'pipeline/rows.py',
        1,
        'PAGE_LIMIT = int(os.environ["fetch_widget_rows"])'
      );
      first.language = 'python';
      const second = lineChunk('pipeline/rows.py', 4, 'PAGE_SIZE = 50  # pagination');
      second.language = 'python';
      const distractor = lineChunk('pipeline/pages.py', 1, 'PAGINATION_NOTE = "pagination only"');
      distractor.language = 'python';
      const fixture = await searchFixture([first, second, distractor]);
      try {
        const results = await fixture.search('Where does fetch_widget_rows apply pagination?');
        expect(basenames(results)).toEqual(['rows.py']);
      } finally {
        await fixture.cleanup();
      }
    });

    it('keeps the declaration and import-proof contract for a declared snake_case name', async () => {
      // A fixture rewrites chunk paths, so each one gets fresh chunks.
      const chunks = () => [
        lineChunk(
          'src/rows.ts',
          1,
          'import "./billing.js";\nexport function fetch_widget_rows() { return true; }',
          'fetch_widget_rows'
        ),
        lineChunk(
          'src/billing.ts',
          1,
          'export const billing = { invoice: "paid", refund: "pending" };'
        )
      ];
      const withProof = await searchFixture(chunks(), true);
      try {
        const results = await withProof.search('fetch_widget_rows billing invoice refund');
        expect(basenames(results).sort()).toEqual(['billing.ts', 'rows.ts']);
      } finally {
        await withProof.cleanup();
      }
      // Without an indexed edge the import text is not proof, exactly as for camelCase.
      const withoutProof = await searchFixture(chunks());
      try {
        const results = await withoutProof.search('fetch_widget_rows billing invoice refund');
        expect(basenames(results)).toEqual(['billing.ts']);
      } finally {
        await withoutProof.cleanup();
      }
    });

    it('does not let a literal mention corroborate a name that another file declares', async () => {
      const fixture = await searchFixture([
        lineChunk(
          'src/rows.ts',
          1,
          'export function fetch_widget_rows() { return true; }',
          'fetch_widget_rows'
        ),
        lineChunk('src/caller.ts', 1, 'export const rows = fetch_widget_rows();'),
        lineChunk('src/caller.ts', 2, 'export const note = "pagination is unrelated here";')
      ]);
      try {
        expect(await fixture.search('Where does fetch_widget_rows apply pagination?')).toEqual([]);
      } finally {
        await fixture.cleanup();
      }
    });

    it('does not count a comment-only mention of an undeclared identifier', async () => {
      for (const comment of [
        'export const limit = 3; // WIDGET_RETRY_LIMIT was removed',
        '/*\nWIDGET_RETRY_LIMIT was removed\n*/\nexport const limit = 3;'
      ]) {
        const fixture = await searchFixture([
          lineChunk('src/notes.ts', 1, comment),
          lineChunk(
            'src/notes.ts',
            comment.split('\n').length + 1,
            'export const note = "throttling is unrelated here";'
          )
        ]);
        try {
          expect(
            await fixture.search('How is WIDGET_RETRY_LIMIT combined with throttling?')
          ).toEqual([]);
        } finally {
          await fixture.cleanup();
        }
      }
    });

    it.each([
      {
        name: 'decrement operands',
        admitted: true,
        sources: [
          '--process.env.WIDGET_RETRY_LIMIT;',
          'process.env.WIDGET_RETRY_LIMIT--;',
          'const limit = count-- + process.env.WIDGET_RETRY_LIMIT;'
        ]
      },
      {
        name: 'private field initializers',
        admitted: true,
        sources: ['class Limits { #value = process.env.WIDGET_RETRY_LIMIT; }']
      },
      {
        name: 'comments after quoted regex patterns',
        admitted: false,
        sources: [
          "export const pattern = /'/; // WIDGET_RETRY_LIMIT was removed",
          "export const pattern = /['//]/; /* WIDGET_RETRY_LIMIT was removed */"
        ]
      },
      {
        name: 'identifiers after regex character classes',
        admitted: true,
        sources: [
          'const pattern = /[//]/; const limit = settings.WIDGET_RETRY_LIMIT;',
          'const pattern = /[//]/; const key = "WIDGET_RETRY_LIMIT";'
        ]
      },
      {
        name: 'comments inside template substitutions',
        admitted: false,
        sources: [
          'export const text = `${3 /* WIDGET_RETRY_LIMIT was removed */}`;',
          'export const text = `${{ nested: `${3 // WIDGET_RETRY_LIMIT was removed\n}` }.nested}`;'
        ]
      }
    ])(
      'handles $name when collecting literal identifier evidence',
      async ({ admitted, sources }) => {
        for (const source of sources) {
          const fixture = await searchFixture([
            lineChunk('src/settings.ts', 1, source),
            lineChunk(
              'src/settings.ts',
              source.split('\n').length + 1,
              'export const note = "throttling is unrelated here";'
            )
          ]);
          try {
            const results = await fixture.search(
              'How is WIDGET_RETRY_LIMIT combined with throttling?'
            );
            expect.soft(basenames(results), source).toEqual(admitted ? ['settings.ts'] : []);
          } finally {
            await fixture.cleanup();
          }
        }
      }
    );

    it.each([
      {
        language: 'python',
        file: 'src/settings.py',
        source: 'value = total // settings.WIDGET_RETRY_LIMIT',
        clue: 'note = "throttling is unrelated here"'
      },
      {
        language: 'css',
        file: 'src/settings.css',
        source: '#panel { content: "WIDGET_RETRY_LIMIT"; }',
        clue: '.note { content: "throttling is unrelated here"; }'
      }
    ])(
      'preserves executable identifier evidence in $language',
      async ({ language, file, source, clue }) => {
        const fixture = await searchFixture([
          { ...lineChunk(file, 1, source), language },
          { ...lineChunk(file, 2, clue), language }
        ]);
        try {
          expect(
            basenames(await fixture.search('How is WIDGET_RETRY_LIMIT combined with throttling?'))
          ).toEqual([path.basename(file)]);
        } finally {
          await fixture.cleanup();
        }
      }
    );

    it.each([
      {
        name: 'a YAML comment after an apostrophe in a plain value',
        language: 'yaml',
        file: 'deploy/settings.yaml',
        source: "description: Don't retry\n# WIDGET_RETRY_LIMIT was removed\nmode: throttling",
        admitted: false
      },
      {
        name: 'a YAML comment after an apostrophe in a sequence item',
        language: 'yaml',
        file: 'deploy/steps.yml',
        source:
          "steps:\n  - name: Don't cache\n    # WIDGET_RETRY_LIMIT is gone\n    run: echo throttling",
        admitted: false
      },
      {
        name: 'a YAML comment after a backslash in a single-quoted value',
        language: 'yaml',
        file: 'deploy/paths.yaml',
        source: "root: 'C:\\'\n# WIDGET_RETRY_LIMIT was removed\nmode: throttling",
        admitted: false
      },
      {
        name: 'a hash inside a quoted YAML value',
        language: 'yaml',
        file: 'deploy/limits.yaml',
        source: "limits:\n  - '# WIDGET_RETRY_LIMIT'\nmode: throttling",
        admitted: true
      },
      {
        name: 'a hash inside an unquoted YAML plain scalar',
        language: 'yaml',
        file: 'deploy/retries.yaml',
        source: 'setting: config#WIDGET_RETRY_LIMIT\nmode: throttling',
        admitted: true
      },
      {
        name: 'a quoted YAML hash after a plain hash in a flow list',
        language: 'yaml',
        file: 'deploy/limits.yaml',
        source: 'items: [config#keep, "value # WIDGET_RETRY_LIMIT"]\nmode: throttling',
        admitted: true
      },
      {
        name: 'a multiline quoted YAML hash after a plain hash in a flow list',
        language: 'yaml',
        file: 'deploy/limits.yaml',
        source: 'items: [config#keep, "value\n  # WIDGET_RETRY_LIMIT"]\nmode: throttling',
        admitted: true
      },
      {
        name: 'a quoted YAML hash in a flow list after an anchor',
        language: 'yaml',
        file: 'deploy/limits.yaml',
        source: 'items: &defaults ["value # WIDGET_RETRY_LIMIT"]\nmode: throttling',
        admitted: true
      },
      {
        name: 'a quoted YAML hash in a flow list after a leading byte-order mark',
        language: 'yaml',
        file: 'deploy/limits.yaml',
        source: '\uFEFF[config, "value # WIDGET_RETRY_LIMIT"]\nmode: throttling',
        admitted: true
      },
      {
        name: 'a YAML comment after a colon and quote inside a plain value',
        language: 'yaml',
        file: 'deploy/settings.yaml',
        source: "key: prefix:'text # WIDGET_RETRY_LIMIT\nmode: throttling",
        admitted: false
      },
      {
        name: 'a YAML comment after a comma and quote inside a block plain value',
        language: 'yaml',
        file: 'deploy/settings.yaml',
        source: "key: a,'b # WIDGET_RETRY_LIMIT\nmode: throttling",
        admitted: false
      },
      {
        name: 'a quoted hash inside a YAML literal block scalar',
        language: 'yaml',
        file: 'deploy/notes.yaml',
        source: 'mode: throttling\nnote: |\n  "value # WIDGET_RETRY_LIMIT"',
        admitted: true
      },
      {
        name: 'a YAML comment after a block scalar on a document marker line',
        language: 'yaml',
        file: 'deploy/notes.yaml',
        source:
          '--- |-\n  [\n...\n---\nvalue: value#kept,"text # WIDGET_RETRY_LIMIT\nmode: throttling',
        admitted: false
      },
      {
        name: 'a YAML comment dedented below a root block scalar indentation indicator',
        language: 'yaml',
        file: 'deploy/notes.yaml',
        source: '--- |2\n  throttling\n # WIDGET_RETRY_LIMIT\n',
        admitted: false
      },
      {
        name: 'a whole-line comment in a file with an extra extension',
        language: 'plaintext',
        file: 'config/settings.conf',
        source: '# WIDGET_RETRY_LIMIT was removed\nmode: throttling',
        admitted: false
      },
      {
        name: 'a whole-line comment after a leading byte-order mark in a file with an extra extension',
        language: 'plaintext',
        file: 'config/settings.conf',
        source: '\uFEFF# WIDGET_RETRY_LIMIT was removed\nmode: throttling',
        admitted: false
      },
      {
        name: 'a real identifier in a file with an extra extension',
        language: 'plaintext',
        file: 'config/settings.conf',
        source: 'key = WIDGET_RETRY_LIMIT\nmode: throttling',
        admitted: true
      },
      {
        name: 'an XML comment after an apostrophe in text',
        language: 'xml',
        file: 'config/settings.xml',
        source:
          "<note>it's here</note>\n<!-- WIDGET_RETRY_LIMIT was removed -->\n<mode>throttling</mode>",
        admitted: false
      },
      {
        name: 'an XML value after an apostrophe in text',
        language: 'xml',
        file: 'config/limits.xml',
        source:
          "<note>it's here</note>\n<limit>WIDGET_RETRY_LIMIT</limit>\n<mode>throttling</mode>",
        admitted: true
      },
      {
        name: 'an HTML comment after an apostrophe in text',
        language: 'html',
        file: 'public/settings.html',
        source: "<p>Don't panic</p>\n<!-- WIDGET_RETRY_LIMIT was removed -->\n<p>throttling</p>",
        admitted: false
      },
      {
        name: 'an MDX comment after an apostrophe in prose',
        language: 'mdx',
        file: 'docs/settings.mdx',
        source: "Don't panic.\n{/* WIDGET_RETRY_LIMIT was removed */}\nRead the throttling guide.",
        admitted: false
      },
      {
        name: 'a Vue comment after an apostrophe in template text',
        language: 'vue',
        file: 'src/Notes.vue',
        source:
          "<template>\n  <p>Don't panic</p>\n  <!-- WIDGET_RETRY_LIMIT was removed -->\n</template>\n<script>\nexport const mode = 'throttling';\n</script>",
        admitted: false
      },
      {
        name: 'a Vue script string with slashes after an apostrophe in template text',
        language: 'vue',
        file: 'src/Limits.vue',
        source:
          "<template>\n  <p>Don't panic</p>\n</template>\n<script>\nexport const url = 'https://api/' + WIDGET_RETRY_LIMIT;\nexport const mode = 'throttling';\n</script>",
        admitted: true
      },
      {
        name: 'a PHP comment after an apostrophe in inline HTML',
        language: 'php',
        file: 'src/inline.php',
        source:
          "<p>Don't panic</p>\n<?php # WIDGET_RETRY_LIMIT was removed ?>\n<?php $mode = 'throttling'; ?>",
        admitted: false
      },
      {
        name: 'a PHP hash comment',
        language: 'php',
        file: 'src/Notes.php',
        source: "<?php\n# WIDGET_RETRY_LIMIT was removed\nfunction mode() { return 'throttling'; }",
        admitted: false
      },
      {
        name: 'a PHP 8 attribute',
        language: 'php',
        file: 'src/Settings.php',
        source:
          "<?php\n#[Retry(limit: WIDGET_RETRY_LIMIT)]\nfunction mode() { return 'throttling'; }",
        admitted: true
      }
    ])(
      'handles $name in a language without a grammar',
      async ({ language, file, source, admitted }) => {
        const fixture = await searchFixture([{ ...lineChunk(file, 1, source), language }]);
        try {
          expect(
            basenames(await fixture.search('How is WIDGET_RETRY_LIMIT combined with throttling?'))
          ).toEqual(admitted ? [path.basename(file)] : []);
        } finally {
          await fixture.cleanup();
        }
      }
    );

    it('rejects a YAML comment after a pipe in a plain scalar continuation', async () => {
      const file = 'deploy/notes.yaml';
      const source = 'note: first\n  |\n  # WIDGET_RETRY_LIMIT\nnext: 1\n';
      const fixture = await searchFixture([{ ...lineChunk(file, 1, source), language: 'yaml' }]);
      try {
        expect(
          basenames(await fixture.search('How is WIDGET_RETRY_LIMIT used in the note?'))
        ).toEqual([]);
      } finally {
        await fixture.cleanup();
      }
    });

    it('keeps a real identifier match when comment-only chunks fill the candidate window', async () => {
      const fixture = await searchFixture([
        ...Array.from({ length: 800 }, (_, index) =>
          lineChunk('src/archive.ts', index + 1, '// WIDGET_RETRY_LIMIT was removed')
        ),
        lineChunk('src/settings.ts', 1, 'const retry = process.env.WIDGET_RETRY_LIMIT;'),
        lineChunk('src/settings.ts', 2, 'export const note = "throttling is unrelated here";')
      ]);
      try {
        expect(
          basenames(await fixture.search('How is WIDGET_RETRY_LIMIT combined with throttling?'))
        ).toEqual(['settings.ts']);
      } finally {
        await fixture.cleanup();
      }
    });

    it('keeps a real identifier match when comment-only files fill the source inspection budget', async () => {
      // Each mention sits in its own file, so every one would cost a source
      // inspection. None can reach two distinct clues, so none may starve settings.
      const fixture = await searchFixture([
        ...Array.from({ length: 800 }, (_, index) =>
          lineChunk(`src/archive-${index}.ts`, 1, '// WIDGET_RETRY_LIMIT was removed')
        ),
        lineChunk('src/settings.ts', 1, 'const retry = process.env.WIDGET_RETRY_LIMIT;'),
        lineChunk('src/settings.ts', 2, 'export const note = "throttling is unrelated here";')
      ]);
      try {
        expect(
          basenames(await fixture.search('How is WIDGET_RETRY_LIMIT combined with throttling?'))
        ).toEqual(['settings.ts']);
      } finally {
        await fixture.cleanup();
      }
    }, 60000);

    it.each([
      ['policies', 'export const policies = [process.env.WIDGET_RETRY_LIMIT];'],
      ['policies', 'export const retryPolicies = [process.env.WIDGET_RETRY_LIMIT];'],
      ['entries', 'export const entries = [process.env.WIDGET_RETRY_LIMIT];']
    ])(
      'ranks an admissible "%s" plural match ahead of files that cannot be admitted: %s',
      async (plural, source) => {
        // Admission normalizes "policies" to "policy"; the bounded window must
        // count that clue the same way, or 800 inadmissible files starve it.
        const singular = plural.replace(/ies$/, 'y');
        const fixture = await searchFixture([
          lineChunk('src/settings.ts', 1, source),
          ...Array.from({ length: 800 }, (_, index) => [
            lineChunk(`src/archive-${index}.ts`, 1, '// WIDGET_RETRY_LIMIT was removed'),
            lineChunk(`src/archive-${index}.ts`, 2, `export const mode = "${singular}";`)
          ]).flat()
        ]);
        try {
          expect(
            basenames(await fixture.search(`How is WIDGET_RETRY_LIMIT combined with ${plural}?`))
          ).toEqual(['settings.ts']);
        } finally {
          await fixture.cleanup();
        }
      },
      60000
    );

    it('ranks an admissible "-ize" verb match for an "-ization" query ahead of files that cannot be admitted', async () => {
      // Admission links "serialization" to "serializeAsJSON" through the bare
      // "-ize" verb; the bounded window must count that clue the same way.
      const fixture = await searchFixture([
        lineChunk(
          'src/settings.ts',
          1,
          'export const serializeAsJSON = [process.env.WIDGET_RETRY_LIMIT];'
        ),
        ...Array.from({ length: 800 }, (_, index) => [
          lineChunk(`src/archive-${index}.ts`, 1, '// WIDGET_RETRY_LIMIT was removed'),
          lineChunk(`src/archive-${index}.ts`, 2, 'export const mode = "serialization";')
        ]).flat()
      ]);
      try {
        expect(
          basenames(await fixture.search('How is WIDGET_RETRY_LIMIT combined with serialization?'))
        ).toEqual(['settings.ts']);
      } finally {
        await fixture.cleanup();
      }
    }, 60000);

    it('rejects comment-only identifiers when a block comment crosses a chunk boundary', async () => {
      const file = 'src/settings.css';
      const source = [
        '/*',
        ...Array(49).fill('archived context'),
        'WIDGET_RETRY_LIMIT',
        '*/',
        '.note { content: "throttling is unrelated here"; }'
      ].join('\n');
      const chunks = await createChunksFromCode(source, file, file, 'css', []);
      expect(chunks.map(({ startLine, endLine }) => [startLine, endLine])).toEqual([
        [1, 50],
        [51, 53]
      ]);
      const fixture = await searchFixture(chunks);
      try {
        expect(await fixture.search('How is WIDGET_RETRY_LIMIT combined with throttling?')).toEqual(
          []
        );
      } finally {
        await fixture.cleanup();
      }
    });

    it('keeps identifiers in config strings but rejects longer names with Unicode neighbors', async () => {
      const literalConfig = await searchFixture([
        lineChunk('src/settings.json', 1, '{ "WIDGET_RETRY_LIMIT": 3 }'),
        lineChunk('src/settings.json', 2, '{ "note": "throttling is unrelated here" }')
      ]);
      try {
        expect(
          basenames(
            await literalConfig.search('How is WIDGET_RETRY_LIMIT combined with throttling?')
          )
        ).toEqual(['settings.json']);
      } finally {
        await literalConfig.cleanup();
      }

      const unicodeNeighbors = await searchFixture([
        lineChunk('src/settings.ts', 1, 'export const limit = process.env.WIDGET_RETRY_LIMITé;'),
        lineChunk('src/settings.ts', 2, 'export const limit2 = process.env.éWIDGET_RETRY_LIMIT;'),
        lineChunk('src/settings.ts', 3, 'export const note = "throttling is unrelated here";')
      ]);
      try {
        expect(
          await unicodeNeighbors.search('How is WIDGET_RETRY_LIMIT combined with throttling?')
        ).toEqual([]);
      } finally {
        await unicodeNeighbors.cleanup();
      }
    });

    it('treats camelCase literals the same way', async () => {
      const fixture = await searchFixture([
        lineChunk('src/settings.ts', 1, 'export const limit = config.widgetRetryLimit ?? 3;'),
        lineChunk('src/settings.ts', 2, 'export const note = "throttling is unrelated here";'),
        lineChunk('src/unrelated.ts', 1, 'export const note = "throttling elsewhere";')
      ]);
      try {
        const results = await fixture.search('How is widgetRetryLimit combined with throttling?');
        expect(basenames(results)).toEqual(['settings.ts']);
      } finally {
        await fixture.cleanup();
      }
    });

    it('prefers the chunk that holds the identifier as the file representative', async () => {
      const fixture = await searchFixture([
        lineChunk('src/settings.ts', 1, 'export const note = "throttling is unrelated here";'),
        lineChunk(
          'src/settings.ts',
          2,
          'export const limit = process.env.WIDGET_RETRY_LIMIT ?? "3";'
        )
      ]);
      try {
        const results = await fixture.search('How is WIDGET_RETRY_LIMIT combined with throttling?');
        expect(basenames(results)).toEqual(['settings.ts']);
        expect(results[0].snippet).toContain('WIDGET_RETRY_LIMIT');
      } finally {
        await fixture.cleanup();
      }
    });

    it('orders a file that holds the identifier above a file with the same number of natural clues', async () => {
      const fixture = await searchFixture([
        lineChunk('src/plain.ts', 1, 'export const a = "combined throttling";'),
        lineChunk(
          'src/settings.ts',
          1,
          'export const limit = process.env.WIDGET_RETRY_LIMIT ?? "3";'
        ),
        lineChunk('src/settings.ts', 2, 'export const note = "throttling is unrelated here";')
      ]);
      try {
        const results = await fixture.search('How is WIDGET_RETRY_LIMIT combined with throttling?');
        expect(basenames(results)).toEqual(['settings.ts', 'plain.ts']);
      } finally {
        await fixture.cleanup();
      }
    });

    it('does not count a longer name that merely contains the identifier', async () => {
      const fixture = await searchFixture([
        lineChunk('src/legacy.ts', 1, 'export const old = process.env.DATABASE_URL_OLD;'),
        lineChunk('src/legacy.ts', 2, 'export const note = "routing is unrelated here";'),
        lineChunk('src/prefixed.ts', 1, 'export const mine = process.env.MY_BASE_URL;'),
        lineChunk('src/prefixed.ts', 2, 'export const note = "routing is unrelated here too";'),
        lineChunk('src/suffixed.ts', 1, 'export const next = process.env.BASE_URL_V2;'),
        lineChunk('src/suffixed.ts', 2, 'export const note = "routing is unrelated here as well";')
      ]);
      try {
        expect(await fixture.search('How is BASE_URL combined with routing?')).toEqual([]);
      } finally {
        await fixture.cleanup();
      }
    });

    it('admits only the file with the whole identifier when whole and longer names coexist', async () => {
      const fixture = await searchFixture([
        lineChunk('src/legacy.ts', 1, 'export const old = process.env.DATABASE_URL_OLD;'),
        lineChunk('src/legacy.ts', 2, 'export const note = "routing is unrelated here";'),
        lineChunk('src/current.ts', 1, 'export const base = process.env.BASE_URL;'),
        lineChunk('src/current.ts', 2, 'export const note = "routing is unrelated here";')
      ]);
      try {
        const results = await fixture.search('How is BASE_URL combined with routing?');
        expect(basenames(results)).toEqual(['current.ts']);
      } finally {
        await fixture.cleanup();
      }
    });

    it('does not let an identifier absent from every file manufacture a match', async () => {
      const fixture = await searchFixture([
        lineChunk('src/settings.ts', 1, 'export const note = "throttling is unrelated here";')
      ]);
      try {
        expect(await fixture.search('How is MISSING_FLAG_NAME combined with throttling?')).toEqual(
          []
        );
      } finally {
        await fixture.cleanup();
      }
    });

    it('does not admit a file on the identifier alone when every natural word is unsupported', async () => {
      const fixture = await searchFixture([
        lineChunk(
          'src/settings.ts',
          1,
          'export const limit = process.env.WIDGET_RETRY_LIMIT ?? "3";'
        )
      ]);
      try {
        expect(await fixture.search('How is WIDGET_RETRY_LIMIT holographic pineapple?')).toEqual(
          []
        );
      } finally {
        await fixture.cleanup();
      }
    });

    it('does not use one identifier mention to corroborate another file', async () => {
      const fixture = await searchFixture([
        lineChunk(
          'src/settings.ts',
          1,
          'export const limit = process.env.WIDGET_RETRY_LIMIT ?? "3";'
        ),
        lineChunk('src/unrelated.ts', 1, 'export const note = "throttling elsewhere";')
      ]);
      try {
        expect(await fixture.search('How is WIDGET_RETRY_LIMIT combined with throttling?')).toEqual(
          []
        );
      } finally {
        await fixture.cleanup();
      }
    });

    it('lets two distinct identifiers in one file corroborate each other, but not a single one', async () => {
      const fixture = await searchFixture([
        lineChunk(
          'src/pair.ts',
          1,
          'export const both = [process.env.WIDGET_RETRY_LIMIT, process.env.WIDGET_BACKOFF_MS];'
        ),
        lineChunk('src/single.ts', 1, 'export const one = process.env.WIDGET_RETRY_LIMIT;')
      ]);
      try {
        const results = await fixture.search('WIDGET_RETRY_LIMIT and WIDGET_BACKOFF_MS');
        expect(basenames(results)).toEqual(['pair.ts']);
      } finally {
        await fixture.cleanup();
      }
    });
  });
});
