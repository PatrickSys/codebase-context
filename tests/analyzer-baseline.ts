import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const master = 'ffe0f3126025069db8a10dfa0287b05fe7a20125';

// Set CBC_COMPARE_ANALYZERS=1 to require the comparison even in shallow checkouts.
export const compareAnalyzers =
  process.env.CBC_COMPARE_ANALYZERS === '1' ||
  spawnSync('git', ['-C', root, 'cat-file', '-e', `${master}^{commit}`], { stdio: 'ignore' })
    .status === 0;

export async function loadMasterAnalyzer<Module>(sourcePath: string): Promise<Module> {
  const source = execFileSync('git', ['-C', root, 'show', `${master}:${sourcePath}`], {
    encoding: 'utf8'
  });
  const dir = await mkdtemp(path.join(root, 'tests', '.analyzer-master-'));
  try {
    // Load the historical module with the same shared dependencies as the current analyzer.
    const relocated = source.replace(/(\bfrom ['"])(\.\.?\/[^'"]+)/g, (_, prefix, specifier) => {
      const target = path.posix.join(path.posix.dirname(sourcePath), specifier);
      return `${prefix}../../${target}`;
    });
    const modulePath = path.join(dir, 'index.ts');
    await writeFile(modulePath, relocated);
    return (await import(/* @vite-ignore */ modulePath)) as Module;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
