import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveIndexArtifact } from '../src/core/index-generation.js';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { INTELLIGENCE_FILENAME } from '../src/constants/codebase-context.js';
import { rmWithRetries } from './test-helpers.js';

/**
 * Index a tiny project and return the canonical FastAPI Depends() snippet that
 * get_team_patterns would report for dependency injection.
 */
async function canonicalDependsSnippet(files: Record<string, string>): Promise<string> {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), 'cbc-python-snippet-'));
  try {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(rootPath, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }

    await new CodebaseIndexer({ rootPath, config: { skipEmbedding: true } }).index();
    const intelligencePath = await resolveIndexArtifact(rootPath, INTELLIGENCE_FILENAME);
    const intelligence = JSON.parse(await readFile(intelligencePath, 'utf-8')) as {
      patterns?: {
        dependencyInjection?: { primary?: { canonicalExample?: { snippet?: string } } };
      };
    };

    const snippet = intelligence.patterns?.dependencyInjection?.primary?.canonicalExample?.snippet;
    expect(snippet).toBeDefined();
    return snippet as string;
  } finally {
    await rmWithRetries(rootPath);
  }
}

describe('Python canonical snippets come from code, not documentation', () => {
  it('ignores a docstring example that precedes the real Depends() use', async () => {
    const file = [
      '"""Dependency wiring example:',
      '',
      '    def handler(user=Depends(not_real)):',
      '        ...',
      '"""',
      '',
      'from fastapi import Depends',
      '',
      'def handler(user=Depends(real_factory)):',
      '    return user'
    ].join('\n');

    const snippet = await canonicalDependsSnippet({ 'app/handlers.py': file });

    expect(snippet).toContain('real_factory');
    expect(snippet).not.toContain('not_real');
  });

  it('ignores a commented-out Depends() far above the real call', async () => {
    const content = [
      'from fastapi import Depends',
      '',
      ...Array.from({ length: 14 }, (_, index) => `SETTING_${index} = ${index}`),
      '# Depends(fake_dependency)',
      ...Array.from({ length: 13 }, (_, index) => `OTHER_${index} = ${index}`),
      'def get_current_user(user=Depends(load_user)):',
      '    return user'
    ].join('\n');

    const lines = content.split('\n');
    const commentLine = lines.findIndex((line) => line.includes('fake_dependency'));
    const realCallLine = lines.findIndex((line) => line.includes('load_user'));
    expect(realCallLine - commentLine).toBe(14);

    const snippet = await canonicalDependsSnippet({ 'app/users.py': content });

    expect(snippet).toContain('Depends(load_user)');
    expect(snippet).not.toContain('fake_dependency');
  });
});
