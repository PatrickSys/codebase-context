import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

const embedded = vi.hoisted((): string[] => []);
vi.mock('../src/embeddings/index.js', async (importOriginal) => {
  const vector = (): number[] => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
  return {
    ...(await importOriginal<typeof import('../src/embeddings/index.js')>()),
    getEmbeddingProvider: vi.fn(async () => ({
      embed: async () => vector(),
      embedBatch: async (texts: string[]) => {
        embedded.push(...texts);
        return texts.map(vector);
      }
    }))
  };
});

import { CodebaseIndexer } from '../src/core/indexer.js';
import { analyzerRegistry } from '../src/core/analyzer-registry.js';
import { CodebaseSearcher } from '../src/core/search.js';
import { assessSearchQuality } from '../src/core/search-quality.js';
import { isTestingRelatedQuery } from '../src/preflight/query-scope.js';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';
import { rmWithRetries } from './test-helpers.js';

const REFUND = `def settle_refund_ledger(order):
    """Settle the refund ledger for a cancelled order."""
    ledger = order.refund_ledger
    ledger.settle(order.cancelled_total)
    return ledger.balance
`;

const refundTest = (index: number): string => `def test_settle_refund_ledger_case_${index}():
    """Settle the refund ledger for a cancelled order, case ${index}."""
    order = make_cancelled_order(${index})
    settle_refund_ledger(order)
    assert order.refund_ledger.balance == ${index}
`;

describe('source files and test files in search', () => {
  let tempDir: string;

  beforeEach(async () => {
    analyzerRegistry.register(new GenericAnalyzer());
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'source-before-tests-'));
  });

  afterEach(async () => {
    await rmWithRetries(tempDir);
  });

  async function indexProject(root: string, maxChunks?: number): Promise<CodebaseSearcher> {
    await fs.mkdir(path.join(root, 'billing'), { recursive: true });
    await fs.mkdir(path.join(root, 'tests'), { recursive: true });
    await fs.writeFile(path.join(root, 'billing', 'refunds.py'), REFUND);
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        fs.writeFile(path.join(root, 'tests', `test_refunds_${index}.py`), refundTest(index))
      )
    );
    await new CodebaseIndexer({
      rootPath: root,
      config: { skipEmbedding: true, ...(maxChunks ? { parsing: { maxChunks } } : {}) }
    }).index();
    return new CodebaseSearcher(root);
  }

  const files = async (searcher: CodebaseSearcher, query: string): Promise<string[]> =>
    (await searcher.search(query, 5)).map((result) => path.basename(result.filePath));

  it('answers a behaviour question with the Python source, not with its tests', async () => {
    const searcher = await indexProject(tempDir);
    const found = await files(
      searcher,
      'where do we settle the refund ledger for a cancelled order'
    );
    expect(found[0]).toBe('refunds.py');
    expect(found.filter((file) => file.startsWith('test_')).length).toBeLessThanOrEqual(1);
  });

  it('keeps the source searchable when tests alone exceed the chunk limit', async () => {
    const searcher = await indexProject(tempDir, 3);
    expect(await files(searcher, 'settle_refund_ledger')).toContain('refunds.py');
  });

  it('still finds a Python test that the query names', async () => {
    const query = 'test_settle_refund_ledger_case_4';
    const results = await (await indexProject(tempDir)).search(query, 5);
    expect(path.basename(results[0].filePath)).toBe('test_refunds_4.py');
    expect(assessSearchQuality(query, results, tempDir).status).toBe('ok');
  });

  it('finds a named function that lives in a tests folder', async () => {
    await fs.mkdir(path.join(tempDir, 'billing', 'tests'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'billing', 'tests', 'pricing.py'),
      'def quote_refund_price(order):\n    return order.price\n'
    );
    await Promise.all(
      ['cart', 'checkout', 'history'].map((name) =>
        fs.writeFile(
          path.join(tempDir, 'billing', `${name}.py`),
          `def ${name}_total(order):\n    return quote_refund_price(order)\n`
        )
      )
    );
    const searcher = await indexProject(tempDir);
    expect((await files(searcher, 'quote_refund_price'))[0]).toBe('pricing.py');
    expect((await files(searcher, 'billing/tests/pricing.py'))[0]).toBe('pricing.py');
  });

  it('does not embed an edited test that is over the chunk limit', async () => {
    const config = { skipEmbedding: false, parsing: { maxChunks: 1 } };
    await indexProject(tempDir, 1);
    embedded.length = 0;
    await new CodebaseIndexer({ rootPath: tempDir, config }).index();
    expect(embedded).toHaveLength(1);
    expect(embedded[0]).toContain('def settle_refund_ledger');

    await fs.writeFile(path.join(tempDir, 'tests', 'test_refunds_0.py'), refundTest(100));
    embedded.length = 0;
    const stats = await new CodebaseIndexer({
      rootPath: tempDir,
      incrementalOnly: true,
      config
    }).index();
    expect(stats.incremental?.changed).toBe(1);
    expect(embedded).toEqual([]);
  });

  it('lists a file in a tests folder once when the query names its function', async () => {
    const body = Array.from({ length: 30 }, (_, i) => `    total_${i} = ${i}\n`).join('');
    await fs.mkdir(path.join(tempDir, 'billing', 'tests'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'billing', 'tests', 'pricing.py'),
      `def quote_refund_price(order):\n${body}    return order.price\n\n\n` +
        `def print_refund(order):\n${body}    return quote_refund_price(order)\n`
    );
    const found = await files(await indexProject(tempDir), 'quote_refund_price');
    expect(found.filter((file) => file === 'pricing.py')).toHaveLength(1);
  });

  it('keeps small files searchable next to files that could fill the index', async () => {
    const body = Array.from({ length: 30 }, (_, i) => `    step_${i} = ${i}\n`).join('');
    const large = Array.from({ length: 12 }, (_, i) => `def large_part_${i}():\n${body}`).join(
      '\n\n'
    );
    await fs.mkdir(path.join(tempDir, 'billing'), { recursive: true });
    for (const name of ['a_large.py', 'z_large.py'])
      await fs.writeFile(path.join(tempDir, 'billing', name), large);
    const searcher = await indexProject(tempDir, 3);
    expect(await files(searcher, 'settle_refund_ledger')).toContain('refunds.py');
  });

  it('treats Go and Python test names as a question about tests', () => {
    for (const query of ['TestSettleRefund', 'test_settle_refund', 'settle_refund_test'])
      expect(isTestingRelatedQuery(query)).toBe(true);
    for (const query of ['Testimonials', 'latest_refund', 'contest'])
      expect(isTestingRelatedQuery(query)).toBe(false);
  });

  it('does not treat a project stored under a tests folder as all tests', async () => {
    const searcher = await indexProject(path.join(tempDir, 'tests', 'fixture-project'));
    const found = await files(
      searcher,
      'where do we settle the refund ledger for a cancelled order'
    );
    expect(found[0]).toBe('refunds.py');
  });
});
