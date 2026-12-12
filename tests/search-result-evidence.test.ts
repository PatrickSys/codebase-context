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

const stores = `export const cacheStore = {
  token() { return "a"; },
  refresh() { return "b"; }
};
export const sessionStore = {
  token() { return "c"; },
  refresh() { return "d"; }
};
`;

it('selects the qualified method before collapsing sibling hits in one file', async () => {
  await index({ 'cache.js': stores });
  const full = await search('sessionStore.refresh');
  expect(full.results[0]).toMatchObject({
    file: expect.stringMatching(/cache\.js:7-7$/),
    scope: 'sessionStore.refresh',
    snippet: expect.stringContaining('return "d"')
  });
  expect(full.searchQuality.status).toBe('ok');
  expect((await search('sessionStore.refresh', 'compact')).results[0]).toMatchObject({
    scope: 'sessionStore.refresh',
    signaturePreview: expect.stringContaining('return "d"')
  });
  expect((await search('cacheStore.refresh')).results[0].snippet).toContain('return "b"');
});

it('prefers the qualified declaration over a mention and rejects a wrong qualifier', async () => {
  await index({
    'cache.js': stores,
    'sessionStore.js': 'export const operation = "sessionStore.refresh";'
  });
  expect((await search('sessionStore.refresh')).results[0].scope).toBe('sessionStore.refresh');
  expect((await search('src/cache.js sessionStore.refresh')).results[0].scope).toBe(
    'sessionStore.refresh'
  );
  expect((await search('src/cache.js missingStore.refresh')).searchQuality.status).toBe(
    'low_confidence'
  );
});

const userSource = 'export function lookupUserRecord(id: string) { return id.toUpperCase(); }';
const settingsSource = 'export function parseTheme(theme: string) { return theme.toLowerCase(); }';
const themeTest = `import { parseTheme } from "./userSettings";
test("theme", () => expect(parseTheme("Blue")).toBe("blue"));
`;

it('does not report a shared filename prefix as test coverage', async () => {
  await index({
    'user.ts': userSource,
    'userSettings.ts': settingsSource,
    'userSettings.test.ts': themeTest
  });
  const user = (await search('lookupUserRecord')).results[0];
  expect(user.file).toMatch(/[/\\]user\.ts:1-1$/);
  expect(user.relationships?.hasTests).toBeUndefined();
  expect(user.hints?.tests).toBeUndefined();

  expect((await search('parseTheme')).results[0]).toMatchObject({
    relationships: { hasTests: true },
    hints: { tests: ['src/userSettings.test.ts'] }
  });
});

it('links only importing tests even when another test has the exact basename', async () => {
  await index({
    'user.ts': userSource,
    'userSettings.ts': settingsSource,
    'user.test.ts': themeTest,
    'records.spec.ts': `import { lookupUserRecord } from "./user";
test("record", () => expect(lookupUserRecord("a")).toBe("A"));`
  });
  expect((await search('lookupUserRecord')).results[0]).toMatchObject({
    relationships: { hasTests: true },
    hints: { tests: ['src/records.spec.ts'] }
  });
});

const deposit = [
  'export function computeDeposit(total: number) {',
  ...Array.from({ length: 35 }, (_, i) => `  total += ${i + 1};`),
  '  const reserveHoldback = total * 0.02;',
  '  return total - reserveHoldback;',
  '}'
];

it.each(['long.ts', 'long.test.ts'])(
  'keeps late query evidence in bounded full and compact snippets for %s',
  async (file) => {
    await index({ [file]: deposit.join('\n') });
    const full = (await search('reserveHoldback')).results[0];
    expect(full.file).toContain(`${file}:1-39`);
    expect(full.snippet).toContain(deposit[36]);
    expect(full.snippet).toContain('[19 earlier lines]');
    expect(full.snippet?.split('\n').slice(-20)).toEqual(deposit.slice(-20));
    expect(full.snippet).not.toContain(deposit[18]);

    const compact = (await search('reserveHoldback', 'compact')).results[0];
    expect(compact.file).toBe(full.file);
    expect(compact.signaturePreview).toBe(deposit.slice(35, 38).join('\n').trim());
  }
);
