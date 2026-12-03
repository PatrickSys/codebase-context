import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { runReviewCli } from '../src/review-cli.js';
import type { ReviewContextPacket } from '../src/review-context.js';

let root: string;
let packet: ReviewContextPacket;
let text: string;

function git(...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Review Fixture',
      '-c',
      'user.email=review@example.test',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.autocrlf=false',
      ...args
    ],
    { cwd: root, encoding: 'utf8' }
  );
}

async function review(...flags: string[]): Promise<string> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    expect(
      await runReviewCli(['--root', root, '--base', 'HEAD~1', '--max-results', '10', ...flags])
    ).toBe(0);
    return log.mock.calls.map(([line]) => String(line) + '\n').join('');
  } finally {
    log.mockRestore();
  }
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'cbc-review-json-')));
  vi.stubEnv('CODEBASE_CONTEXT_CONFIG_PATH', join(root, 'absent-config.json'));
  git('init', '-q', '--object-format=sha1', '--template=');
  await writeFile(join(root, '.gitignore'), '.codebase-context/\n');
  const invoice = (surcharge: number) =>
    [
      'export function calculateInvoiceTotal(subtotal: number) {',
      '  const deliveryFee = 4;',
      `  const surcharge = ${surcharge};`,
      '  const taxable = subtotal + surcharge;',
      `  return taxable + deliveryFee; // ${'x'.repeat(1300)}`,
      '}',
      ''
    ].join('\n');
  await writeFile(join(root, 'surcharge.ts'), invoice(5));
  await writeFile(join(root, 'surcharge.test.ts'), 'export const invoiceCases = [42];\n');
  for (let n = 1; n <= 7; n++) {
    await writeFile(
      join(root, `vendor-${n}.ts`),
      `export function calculateVendor${n}(amount: number) {\n  const surcharge = ${n};\n  return amount + surcharge;\n}\n`
    );
  }
  git('add', '.');
  git('commit', '-qm', 'Add invoice fixture');
  await writeFile(join(root, 'surcharge.ts'), invoice(7));
  git('commit', '-qam', 'Change invoice surcharge');

  packet = JSON.parse(await review('--json'));
  text = await review('--no-index');
}, 30_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});

it('includes a bounded source snippet for every JSON review result', () => {
  const results = packet.searches.flatMap((search) => search.results);
  const invoice = results.find((result) => /surcharge\.ts:\d+-\d+$/.test(result.file));

  expect(invoice?.snippet).toEqual(expect.stringContaining('return taxable + deliveryFee;'));
  expect(invoice?.snippet).toHaveLength(1200);
  for (const result of results) {
    expect(result.snippet).toEqual(expect.any(String));
    expect(result.snippet?.length).toBeLessThanOrEqual(1200);
  }
});

it('keeps the compact JSON result fields and six-result ceiling', () => {
  expect(packet.limits.maxResultsPerQuery).toBe(10);
  expect(packet.searches).toHaveLength(1);
  expect(packet.searches[0].query).toBe('surcharge');
  expect(packet.searches[0].results).toHaveLength(6);
  for (const result of packet.searches[0].results) {
    expect(result.signaturePreview).toEqual(expect.stringContaining('surcharge'));
    expect(result.importedByCount).toBe(0);
    for (const field of [
      'hasTests',
      'relationships',
      'hints',
      'imports',
      'exports',
      'complexity'
    ]) {
      expect(result).not.toHaveProperty(field);
    }
  }
});

it('keeps the compact text output byte-for-byte', () => {
  const base = git('rev-parse', 'HEAD~1').trim();
  const head = git('rev-parse', 'HEAD').trim();
  const diff = git(
    'diff',
    '--no-ext-diff',
    '--binary',
    '--no-color',
    '--find-renames',
    `${base}...${head}`,
    '--'
  );
  const fingerprint = createHash('sha256').update(diff).digest('hex');
  expect(text).toBe(
    [
      'Review context: HEAD~1...HEAD',
      `Commits: ${base.slice(0, 12)} -> ${head.slice(0, 12)}`,
      `Diff: sha256:${fingerprint}`,
      'Changed: 1 files, +1/-1',
      'Searches: 1, related results: 6',
      '',
      'M    surcharge.ts  +1/-1',
      '     signals: surcharge',
      '',
      'Related context',
      '- surcharge  <- surcharge.ts',
      `  ${join(root, 'surcharge.ts')}:1-6  score=0.330  typescript function 'calculateInvoiceTotal' in surcharge.ts.`,
      `  ${join(root, 'vendor-7.ts')}:1-4  score=0.320  typescript function 'calculateVendor7' in vendor-7.ts.`,
      `  ${join(root, 'vendor-6.ts')}:1-4  score=0.310  typescript function 'calculateVendor6' in vendor-6.ts.`,
      `  ${join(root, 'vendor-5.ts')}:1-4  score=0.310  typescript function 'calculateVendor5' in vendor-5.ts.`,
      `  ${join(root, 'vendor-4.ts')}:1-4  score=0.300  typescript function 'calculateVendor4' in vendor-4.ts.`,
      `  ${join(root, 'vendor-3.ts')}:1-4  score=0.300  typescript function 'calculateVendor3' in vendor-3.ts.`,
      '',
      'Use --json for the machine-readable packet including conventions and snippets.',
      ''
    ].join('\n')
  );
});
