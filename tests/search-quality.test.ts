import { describe, expect, it } from 'vitest';
import type { SearchResult } from '../src/types/index.js';
import { assessSearchQuality } from '../src/core/search-quality.js';
import { queryWindowStart } from '../src/core/search-query.js';

function makeResult(filePath: string, score: number): SearchResult {
  return {
    summary: 'summary',
    snippet: 'snippet',
    filePath,
    startLine: 1,
    endLine: 10,
    score,
    relevanceReason: 'match',
    language: 'typescript',
    framework: 'generic',
    componentType: 'service',
    layer: 'core',
    metadata: {}
  };
}

describe('assessSearchQuality', () => {
  it('keeps confidence for an absolute file query with a project root', () => {
    const query = '/project/src/packet.ts parsePacket';
    const root = '/project';
    expect(
      assessSearchQuality(query, [makeResult('/project/src/packet.ts', 0.6)], root)
    ).toMatchObject({
      status: 'ok',
      confidence: 0.6
    });
    expect(assessSearchQuality(query, [makeResult('src/packet.ts', 0.6)], root)).toMatchObject({
      status: 'ok',
      confidence: 0.6
    });
    const sameSuffix = makeResult('/nested/project/src/packet.ts', 0.6);
    expect(assessSearchQuality(query, [sameSuffix], root).status).toBe('low_confidence');

    const windowsQuery = String.raw`C:\project\src\packet.ts parsePacket`;
    const windowsHit = makeResult(String.raw`C:\project\src\packet.ts`, 0.6);
    expect(assessSearchQuality(windowsQuery, [windowsHit], 'C:/project')).toMatchObject({
      status: 'ok',
      confidence: 0.6
    });
  });

  it('keeps confidence for the full file path through a bracketed directory', () => {
    const query = 'app/blog/[id]/page.tsx';
    const root = '/project';
    expect(
      assessSearchQuality(query, [makeResult('/project/app/blog/[id]/page.tsx', 0.6)], root)
    ).toMatchObject({ status: 'ok', confidence: 0.6 });
    expect(
      assessSearchQuality(query, [makeResult('/project/app/blog/[slug]/page.tsx', 0.6)], root)
        .status
    ).toBe('low_confidence');
  });

  it('matches a Next.js route group and a hidden workflow by their full paths', () => {
    for (const file of ['app/(catalog)/shop/opengraph-image.tsx', '.github/workflows/test.yml']) {
      expect(
        assessSearchQuality(file, [makeResult(`/project/${file}`, 0.6)], '/project').status
      ).toBe('ok');
    }
  });

  it('accepts short framework topics and actual dotted identifier uses', () => {
    expect(
      assessSearchQuality('Next.js metadata', [makeResult('src/analyzers/nextjs/index.ts', 0.6)])
        .status
    ).toBe('ok');
    expect(
      assessSearchQuality('Ember.js metadata', [makeResult('src/analyzers/ember/index.ts', 0.6)])
    ).toMatchObject({ status: 'ok', confidence: 0.6 });
    const hit = makeResult('src/core/codebase-map.ts', 0.6);
    hit.snippet = "const ascii = process.env.CODEBASE_CONTEXT_ASCII === '1';";
    expect(
      assessSearchQuality('where is process.env.CODEBASE_CONTEXT_ASCII used', [hit]).status
    ).toBe('ok');
  });

  it('does not require prose abbreviations to appear in the top result', () => {
    const hit = makeResult('src/auth/token-refresh.ts', 0.8);
    for (const query of [
      'how do we refresh tokens, e.g. after expiry?',
      'how are redirects configured, i.e. after login?'
    ]) {
      expect(assessSearchQuality(query, [hit])).toMatchObject({ status: 'ok', confidence: 0.8 });
    }
  });

  it('distinguishes dotted prose topics and abbreviations from explicit references', () => {
    const hit = makeResult('src/auth/redirects.cs', 0.8);
    for (const query of [
      'ASP.NET redirects',
      'how is Next.js used?',
      'how are redirects configured, a.k.a. login redirects?'
    ]) {
      expect(assessSearchQuality(query, [hit])).toMatchObject({ status: 'ok', confidence: 0.8 });
    }
    for (const query of [
      'ASP.NET',
      'where is `ASP.NET` used?',
      'where is missing.ts used?',
      'where is `missing.ts` used?'
    ]) {
      expect(assessSearchQuality(query, [hit])).toMatchObject({
        status: 'low_confidence',
        confidence: 0
      });
    }
    expect(assessSearchQuality('where is redirects.cs used?', [hit])).toMatchObject({
      status: 'ok',
      confidence: 0.8
    });
  });

  it('prefers punctuated qualified evidence over earlier prose and partial matches', () => {
    const name = 'process.env.CODEBASE_CONTEXT_ASCII';
    const evidence = `const ascii = ${name} === '1';`;
    const lines = [
      `// where used: other.${name}_EXTRA`,
      ...Array.from({ length: 29 }, (_, i) => `const filler${i} = ${i};`),
      evidence,
      ...Array.from({ length: 10 }, (_, i) => `const tail${i} = ${i};`)
    ];
    for (const query of [`where is \`${name}\`?`, `where is ${name} used?`]) {
      const start = queryWindowStart(lines, query, 20);
      const hit = makeResult('src/core/codebase-map.ts', 0.8);
      hit.snippet = lines.slice(start, start + 20).join('\n');
      expect(hit.snippet).toContain(evidence);
      expect(assessSearchQuality(query, [hit])).toMatchObject({ status: 'ok', confidence: 0.8 });
    }
  });

  it('keeps quoted query terms visible in bounded snippets', () => {
    const evidence = "const ascii = process.env.CODEBASE_CONTEXT_ASCII === '1';";
    const lines = [
      ...Array.from({ length: 30 }, (_, i) => `const filler${i} = ${i};`),
      evidence,
      ...Array.from({ length: 10 }, (_, i) => `const tail${i} = ${i};`)
    ];
    const query = 'where is `process.env.CODEBASE_CONTEXT_ASCII` used';
    const plain = queryWindowStart(lines, 'where is process.env.CODEBASE_CONTEXT_ASCII used', 20);
    const quoted = queryWindowStart(lines, query, 20);
    expect(quoted).toBe(plain);
    expect(lines.slice(quoted, quoted + 20)).toContain(evidence);

    const hit = makeResult('src/core/codebase-map.ts', 0.8);
    hit.snippet = lines.slice(quoted, quoted + 20).join('\n');
    expect(assessSearchQuality(query, [hit])).toMatchObject({ status: 'ok', confidence: 0.8 });
  });

  it('recognizes a bracketed route basename as a requested file', () => {
    const query = 'pages/blog/[[...slug]].tsx';
    expect(assessSearchQuality(query, [makeResult(query, 0.6)])).toMatchObject({
      status: 'ok',
      confidence: 0.6
    });
    expect(assessSearchQuality(query, [makeResult('pages/blog/page.tsx', 0.6)]).status).toBe(
      'low_confidence'
    );
  });

  it('accepts member access on the requested qualified name', () => {
    const query = 'where is process.env used';
    const hit = makeResult('src/config/runtime.ts', 0.9);
    hit.snippet = 'const mode = process.env.NODE_ENV;';
    expect(assessSearchQuality(query, [hit])).toMatchObject({ status: 'ok', confidence: 0.9 });
    for (const other of ['other.process.env.NODE_ENV', 'process.environment.NODE_ENV']) {
      hit.snippet = `const mode = ${other};`;
      expect(assessSearchQuality(query, [hit]).status).toBe('low_confidence');
    }
  });

  it('preserves the score of an exact dotted symbol without excusing a wrong file', () => {
    const hit = makeResult('src/sessionStore.js', 0.6);
    hit.startLine = hit.endLine = 2;
    hit.metadata.symbolPath = ['sessionStore', 'json'];
    expect(assessSearchQuality('sessionStore.json', [hit])).toMatchObject({
      status: 'ok',
      confidence: 0.6
    });
    for (const query of ['other.json', 'src/sessionStore.json', 'other.js sessionStore.json']) {
      expect(assessSearchQuality(query, [hit]).status).toBe('low_confidence');
    }
  });

  it('keeps confidence for a qualified method ending in a dollar sign', () => {
    const hit = makeResult('src/sessionStore.js', 0.6);
    hit.startLine = hit.endLine = 2;
    hit.metadata.symbolPath = ['sessionStore', 'refresh$'];
    expect(assessSearchQuality('sessionStore.refresh$', [hit])).toMatchObject({
      status: 'ok',
      confidence: 0.6
    });

    hit.metadata.symbolPath = ['sessionStore', 'refresh'];
    expect(assessSearchQuality('sessionStore.refresh$', [hit]).status).toBe('low_confidence');
  });

  it('keeps confidence for a qualified symbol starting with a dollar sign', () => {
    const hit = makeResult('src/sessionStore.js', 0.6);
    hit.startLine = hit.endLine = 2;
    hit.metadata.symbolPath = ['$sessionStore', 'refresh'];
    expect(assessSearchQuality('$sessionStore.refresh', [hit])).toMatchObject({
      status: 'ok',
      confidence: 0.6
    });

    hit.metadata.symbolPath = ['sessionStore', 'refresh'];
    expect(assessSearchQuality('$sessionStore.refresh', [hit]).status).toBe('low_confidence');
  });

  it('keeps confidence when prose includes a topic that looks like a filename', () => {
    const hit = makeResult('next.config.js', 0.6);
    expect(assessSearchQuality('how are Next.js redirects configured', [hit])).toMatchObject({
      status: 'ok',
      confidence: 0.6
    });
    expect(assessSearchQuality('how are next.js redirects configured', [hit])).toMatchObject({
      status: 'ok',
      confidence: 0.6
    });
  });

  it('still requires explicit filenames to match the top hit', () => {
    const hit = makeResult('next.config.js', 0.6);
    for (const query of [
      'Next.js',
      'how are `Next.js` redirects configured',
      'how are docs/Next.js redirects configured',
      'how are redirects configured in other.config.js'
    ]) {
      expect(assessSearchQuality(query, [hit]).status).toBe('low_confidence');
    }
    // A mixed-case filename next to an identifier still asks for that file.
    const wrongCase = makeResult('src/packet.ts', 0.6);
    expect(assessSearchQuality('Packet.ts parsePacket', [wrongCase]).status).toBe('low_confidence');
  });

  it('returns low confidence when no results are returned', () => {
    const quality = assessSearchQuality('find authentication flow', []);

    expect(quality.status).toBe('low_confidence');
    expect(quality.confidence).toBe(0);
    expect(quality.signals).toContain('no results returned');
    expect(quality.nextSteps?.[0]).toMatch(/not evidence that the code is missing/i);
  });

  it('flags test-artifact dominance for non-testing queries', () => {
    const quality = assessSearchQuality('find login redirect implementation', [
      makeResult('src/features/login/login.service.spec.ts', 0.31),
      makeResult('tests/e2e/login-flow.test.ts', 0.29),
      makeResult('src/features/login/login-helpers.spec.ts', 0.28)
    ]);

    expect(quality.status).toBe('low_confidence');
    expect(quality.signals.some((signal) => signal.includes('test artifacts dominate'))).toBe(true);
  });

  it('returns ok when top results are strong and separated', () => {
    const quality = assessSearchQuality('where is order validation implemented', [
      makeResult('src/domain/orders/order-validation.service.ts', 0.78),
      makeResult('src/domain/orders/order-rules.ts', 0.61),
      makeResult('src/domain/orders/order-types.ts', 0.53)
    ]);

    expect(quality.status).toBe('ok');
    expect(quality.confidence).toBeGreaterThanOrEqual(0.5);
  });
});
