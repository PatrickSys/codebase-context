import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodebaseIndexer, type IndexerOptions } from '../src/core/indexer.js';

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('@lancedb/lancedb', () => ({ connect }));
vi.mock('../src/utils/optional-dependency.js', () => ({ assertOptionalDependency: vi.fn() }));

it('reuses unchanged vectors when the configured endpoint returns 768 dimensions', async () => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-dimensions-'));
  const opts: IndexerOptions = {
    rootPath,
    config: {
      skipEmbedding: false,
      embedding: {
        provider: 'openai',
        model: 'nomic-embed-text',
        apiEndpoint: 'http://127.0.0.1:11434/v1',
        apiKey: 'fixture'
      }
    }
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, request: { body: string }) => {
      const { input } = JSON.parse(request.body) as { input: string[] };
      return Response.json({
        data: input.map(() => ({ embedding: Array<number>(768).fill(0.1) }))
      });
    })
  );
  let listSize: number | undefined;
  const table = {
    schema: async () => ({ fields: [{ name: 'vector', type: { listSize } }] }),
    countRows: async () => 1,
    add: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    close: vi.fn()
  };
  connect
    .mockResolvedValueOnce({
      tableNames: async () => [],
      createTable: async (_name: string, records: { vector: number[] }[]) => {
        listSize = records[0].vector.length;
        return table;
      },
      close: vi.fn()
    })
    .mockResolvedValueOnce({
      tableNames: async () => ['code_chunks'],
      openTable: async () => table,
      close: vi.fn()
    });

  try {
    const source = path.join(rootPath, 'prices.ts');
    await fs.writeFile(source, 'export const price = 1;\n');
    await fs.writeFile(path.join(rootPath, 'orders.ts'), 'export const orders = [];\n');
    await new CodebaseIndexer(opts).index();
    expect(listSize).toBe(768);

    await fs.writeFile(source, 'export const price = 2;\n');
    await new CodebaseIndexer({ ...opts, incrementalOnly: true }).index();

    expect(table.delete).toHaveBeenCalledOnce();
    expect(table.add).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
    await fs.rm(rootPath, { recursive: true, force: true });
  }
});
