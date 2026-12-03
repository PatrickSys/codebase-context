import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runReviewCli } from '../src/review-cli.js';

vi.mock('node:child_process', { spy: true });

it('includes the search result source snippet in a JSON review packet', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cbc-review-json-'));
  vi.stubEnv('CODEBASE_CONTEXT_CONFIG_PATH', join(root, 'absent-config.json'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const git = vi.mocked(execFileSync);
  git.mockImplementation((_file, args) => {
    const [command, ...flags] = Array.isArray(args) ? args.slice(2) : [];
    if (command === 'rev-parse') {
      if (flags.includes('--show-toplevel')) return `${root}\n`;
      return `${(flags.includes('HEAD~1^{commit}') ? 'a' : 'b').repeat(40)}\n`;
    }
    if (command === 'status') return '';
    if (command === 'diff') {
      if (flags.includes('--name-status')) return 'M\0invoice.ts\0';
      return [
        'diff --git a/invoice.ts b/invoice.ts',
        '--- a/invoice.ts',
        '+++ b/invoice.ts',
        '@@ -3 +3 @@',
        '-  const surcharge = 5;',
        '+  const surcharge = 7;',
        ''
      ].join('\n');
    }
    throw new Error(`Unexpected Git command: ${command}`);
  });

  try {
    const invoice = join(root, 'invoice.ts');
    const source = [
      'export function calculateInvoiceTotal(subtotal: number) {',
      '  const deliveryFee = 4;',
      '  const surcharge = 7;',
      '  const taxable = subtotal + surcharge;',
      '  return taxable + deliveryFee;',
      '}',
      ''
    ].join('\n');
    await writeFile(invoice, source);

    expect(await runReviewCli(['--root', root, '--base', 'HEAD~1', '--json'])).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    const output = log.mock.calls[0]?.[0];
    expect(typeof output).toBe('string');
    expect(JSON.parse(String(output))).toMatchObject({
      searches: [
        {
          query: 'surcharge',
          results: [
            {
              file: expect.stringMatching(/invoice\.ts:/),
              snippet: expect.stringContaining('return taxable + deliveryFee;')
            }
          ]
        }
      ]
    });
  } finally {
    git.mockReset();
    log.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
