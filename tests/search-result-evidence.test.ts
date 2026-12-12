import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';
import { analyzerRegistry } from '../src/core/analyzer-registry.js';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { makePaths } from '../src/project-state.js';
import { handle } from '../src/tools/search-codebase.js';
import type { SearchResponse } from '../src/tools/types.js';

let rootPath: string;

beforeAll(() => analyzerRegistry.register(new GenericAnalyzer()));
beforeEach(async () => {
  rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'search-evidence-'));
  await fs.mkdir(path.join(rootPath, 'src'));
});
afterEach(async () => {
  await fs.rm(rootPath, { recursive: true, force: true });
});

async function index(files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    await fs.writeFile(path.join(rootPath, 'src', file), text);
  }
  await new CodebaseIndexer({ rootPath, config: { skipEmbedding: true } }).index();
}

async function search(query: string, mode = 'full'): Promise<SearchResponse> {
  const response = await handle(
    { query, limit: 5, mode, includeSnippets: true },
    { rootPath, paths: makePaths(rootPath), indexState: { status: 'ready' }, performIndexing() {} }
  );
  const payload: SearchResponse = JSON.parse(response.content?.[0]?.text ?? '{}');
  expect(payload.status).toBe('success');
  return payload;
}

const lower = 'export function parsePacket(value: string) { return value.toLowerCase(); }';

it('keeps case-distinct definitions and leads with the requested path', async (ctx) => {
  await fs.writeFile(path.join(rootPath, 'src', 'packet.ts'), lower);
  if (await fs.stat(path.join(rootPath, 'src', 'Packet.ts')).catch(() => null)) {
    ctx.skip('The fixture needs a case-sensitive filesystem');
  }
  const upper = 'export function parsePacket(value: string) { return value.toUpperCase(); }';
  await index({ 'Packet.ts': upper, 'packet.ts': lower });

  const requested = await search('src/Packet.ts parsePacket');
  expect(requested.results[0].file).toMatch(/[/\\]Packet\.ts:1-1$/);
  expect(requested.results[0].snippet).toContain(upper);
  expect(requested.searchQuality.status).toBe('ok');
  expect((await search('src/packet.ts parsePacket')).results[0].snippet).toContain(lower);

  const both = await search('parsePacket', 'compact');
  expect(both.results.map((result) => result.signaturePreview).sort()).toEqual(
    [lower, upper].sort()
  );
});

it('withholds confidence when only a different path matches the symbol', async () => {
  await index({ 'packet.ts': lower });
  for (const query of ['other/packet.ts parsePacket', 'other\\packet.ts parsePacket']) {
    expect((await search(query)).searchQuality.status).toBe('low_confidence');
  }
  if (process.platform !== 'win32') {
    expect((await search('src/Packet.ts parsePacket')).searchQuality.status).toBe('low_confidence');
    expect((await search('Packet.ts parsePacket')).searchQuality.status).toBe('low_confidence');
  }
});
