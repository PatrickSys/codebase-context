import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  InternalSourceResolver,
  loadTsconfigCompilerOptions
} from '../src/utils/internal-source-resolver.js';

it('resolves an indexed source named by package.json imports without tsconfig aliases', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cbc-package-import-'));
  try {
    const importer = path.join(root, 'main.js');
    const target = path.join(root, 'target.js');
    await Promise.all([
      writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({ type: 'module', imports: { '#target': './target.js' } })
      ),
      writeFile(importer, "import '#target';\n"),
      writeFile(target, 'export const value = true;\n')
    ]);

    const resolver = await InternalSourceResolver.create(root, [importer, target], {
      compilerOptions: loadTsconfigCompilerOptions(root)
    });
    expect(await resolver.resolve(importer, '#target')).toEqual({
      status: 'resolved',
      path: target,
      target: 'target.js'
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
