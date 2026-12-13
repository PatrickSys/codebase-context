import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';
import {
  detectPythonConventions,
  pythonConventionSnippetPattern
} from '../src/analyzers/generic/python-conventions.js';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { resolveIndexArtifact } from '../src/core/index-generation.js';
import {
  CODEBASE_CONTEXT_DIRNAME,
  INDEX_META_FILENAME
} from '../src/constants/codebase-context.js';
import { resolveProjectPaths } from '../src/project-state.js';
import { handle as getTeamPatterns } from '../src/tools/get-team-patterns.js';
import type { PatternResponse, ToolContext } from '../src/tools/types.js';
import type { IntelligenceData, PatternsData } from '../src/types/index.js';
import { rmWithRetries } from './test-helpers.js';

const ROUTER_MODULE = [
  'from fastapi import APIRouter, Depends',
  'from app.deps import get_session',
  '',
  'router = APIRouter(prefix="/items")',
  '',
  '@router.get("/")',
  'def list_items(session=Depends(get_session)):',
  '    return session.items()'
].join('\n');

const FASTAPI_IMPORT = 'from fastapi import Depends';
const LOCAL_IMPORT = 'from myapp.params import Depends';
const DI_CALL = 'db = Depends(get_db)';
const ROUTE_DEFAULT = 'def route(db=Depends(get_db)):\n    return db';
const ROUTE_ANNOTATION = 'def route(db: Annotated[DB, Depends(get_db)]):\n    return db';
const DEPENDS_PATTERN = { category: 'dependencyInjection', name: 'FastAPI Depends()' };

function pythonCallChain(length: number, leaf: string): string {
  return Array.from({ length }, (_, index) => {
    const callee = index === length - 1 ? leaf : `chain_${index + 1}`;
    return `def chain_${index}():\n    ${callee}()`;
  }).join('\n');
}

function withPythonLineEndings(cases: Array<[string, string, boolean]>) {
  return cases.flatMap(([label, code, expected]) => [
    { label, code, expected, ending: 'LF' },
    { label, code: code.replaceAll('\n', '\r\n'), expected, ending: 'CRLF' }
  ]);
}

async function expectFastApiParseLimitParity(source: string, expected: boolean, newline: string) {
  const tree = await detectPythonConventions(source);
  const fallback = await detectPythonConventions(`# ${'a'.repeat(1024 * 1024)}${newline}${source}`);
  expect(tree).toEqual(
    expected ? [{ category: 'dependencyInjection', name: 'FastAPI Depends()' }] : []
  );
  expect(fallback).toEqual(tree);
}

describe('detectPythonConventions', () => {
  it.each(
    withPythonLineEndings([
      ['class body', `${FASTAPI_IMPORT}\nclass Routes:\n    ${DI_CALL}\n    ${LOCAL_IMPORT}`, true],
      [
        'nested default',
        `def factory():\n    ${FASTAPI_IMPORT}\n    def route(db=Depends(get_db)):\n        return db\n    ${LOCAL_IMPORT}\n    return route`,
        true
      ],
      [
        'try body',
        `${FASTAPI_IMPORT}\ntry:\n    ${DI_CALL}\nexcept RuntimeError:\n    ${LOCAL_IMPORT}`,
        true
      ],
      [
        'try body and else',
        `${FASTAPI_IMPORT}\ntry:\n    ${DI_CALL}\nexcept RuntimeError:\n    ${LOCAL_IMPORT}\nelse:\n    other_db = Depends(get_db)`,
        true
      ],
      [
        'alternative imports',
        `try:\n    ${FASTAPI_IMPORT}\n    ${DI_CALL}\nexcept ImportError:\n    ${LOCAL_IMPORT}\n    ${DI_CALL}`,
        true
      ],
      [
        'try else',
        `${FASTAPI_IMPORT}\ntry:\n    pass\nexcept RuntimeError:\n    ${LOCAL_IMPORT}\nelse:\n    ${DI_CALL}`,
        true
      ],
      ['if else', `${FASTAPI_IMPORT}\nif flag:\n    ${LOCAL_IMPORT}\nelse:\n    ${DI_CALL}`, true]
    ])
  )('resolves FastAPI calls in order within $label ($ending)', async ({ code, expected }) => {
    expect(
      (await detectPythonConventions(code)).some(({ name }) => name === 'FastAPI Depends()')
    ).toBe(expected);
  });

  it.each(
    withPythonLineEndings([
      [
        'call after plain import',
        `${FASTAPI_IMPORT}\nimport os; dependency = Depends(get_db)`,
        true
      ],
      [
        'call after parenthesized import',
        'from fastapi import (Depends); dependency = Depends(get_db)',
        true
      ],
      ['import in inline suite', `${FASTAPI_IMPORT}\nif True: ${LOCAL_IMPORT}\n${DI_CALL}`, false]
    ])
  )(
    'handles multiple Python statements on a line for $label ($ending)',
    async ({ code, expected }) => {
      expect(
        (await detectPythonConventions(code)).some(({ name }) => name === 'FastAPI Depends()')
      ).toBe(expected);
    }
  );

  it.each(
    withPythonLineEndings([
      ['parameter', `${FASTAPI_IMPORT}\n\ndef helper(Depends):\n    return Depends(get_db)`, false],
      [
        'assignment',
        `${FASTAPI_IMPORT}\n\ndef helper():\n    Depends = local_wrapper\n    return Depends(get_db)`,
        false
      ],
      [
        'global shadow',
        `${FASTAPI_IMPORT}\ndef load():\n    global Depends\n    ${LOCAL_IMPORT}\n\nload()\ndependency = Depends(get_db)`,
        false
      ],
      [
        'global FastAPI import',
        `${LOCAL_IMPORT}\ndef load():\n    global Depends\n    ${FASTAPI_IMPORT}\n\nload()\n\n${ROUTE_DEFAULT}`,
        true
      ],
      [
        'global read before the module import',
        `def route():\n    global Depends\n    return Depends(get_db)\n${FASTAPI_IMPORT}`,
        true
      ],
      [
        'global read after its own import',
        `${FASTAPI_IMPORT}\ndef route():\n    global Depends\n    ${LOCAL_IMPORT}\n    return Depends(get_db)`,
        false
      ],
      [
        'nonlocal shadow',
        `def outer():\n    ${FASTAPI_IMPORT}\n    def load():\n        nonlocal Depends\n        ${LOCAL_IMPORT}\n    load()\n    return Depends(get_db)`,
        false
      ],
      [
        'nonlocal FastAPI import',
        `def outer():\n    ${LOCAL_IMPORT}\n    def load():\n        nonlocal Depends\n        ${FASTAPI_IMPORT}\n    load()\n    return Depends(get_db)`,
        true
      ],
      [
        'later local assignment',
        `${FASTAPI_IMPORT}\ndef helper():\n    ${DI_CALL}\n    Depends = wrapper`,
        false
      ],
      ['unpacking assignment', `${FASTAPI_IMPORT}\nfirst, *Depends = values\n${DI_CALL}`, false],
      ['lambda parameter', `${FASTAPI_IMPORT}\nhelper = lambda **Depends: Depends(get_db)`, false]
    ])
  )('resolves Python binding sites for $label ($ending)', async ({ code, expected }) => {
    expect(
      (await detectPythonConventions(code)).some(({ name }) => name === 'FastAPI Depends()')
    ).toBe(expected);
  });

  it.each(
    withPythonLineEndings([
      [
        'an uncalled global writer',
        `${FASTAPI_IMPORT}\ndef configure():\n    global Depends\n    ${LOCAL_IMPORT}\n\n${ROUTE_DEFAULT}`,
        true
      ],
      [
        'an uncalled nonlocal writer',
        `def outer():\n    ${FASTAPI_IMPORT}\n    def load():\n        nonlocal Depends\n        ${LOCAL_IMPORT}\n    def route(db=Depends(get_db)):\n        return db\n    return route`,
        true
      ],
      [
        'a writer called after a default',
        `${FASTAPI_IMPORT}\ndef load():\n    global Depends\n    ${LOCAL_IMPORT}\n\n${ROUTE_DEFAULT}\nload()`,
        true
      ],
      [
        'a writer called from an uncalled function',
        `${FASTAPI_IMPORT}\ndef load():\n    global Depends\n    ${LOCAL_IMPORT}\ndef main():\n    load()\n${ROUTE_DEFAULT}`,
        true
      ],
      [
        'a writer called in a sibling branch',
        `${FASTAPI_IMPORT}\ndef load():\n    global Depends\n    ${LOCAL_IMPORT}\nif flag:\n    load()\nelse:\n    dependency = Depends(get_db)`,
        true
      ],
      [
        'a writer called through another function',
        `${FASTAPI_IMPORT}\ndef load():\n    global Depends\n    ${LOCAL_IMPORT}\ndef main():\n    load()\nmain()\n${ROUTE_DEFAULT}`,
        false
      ],
      [
        'a writer called again after a module import',
        `${FASTAPI_IMPORT}\ndef load():\n    global Depends\n    ${LOCAL_IMPORT}\nload()\n${FASTAPI_IMPORT}\nload()\n${ROUTE_DEFAULT}`,
        false
      ],
      [
        'mutually recursive writers',
        `${FASTAPI_IMPORT}\ndef a():\n    b()\ndef b():\n    global Depends\n    ${LOCAL_IMPORT}\n    a()\na()\n${DI_CALL}`,
        false
      ],
      [
        'a function body reading the final state',
        `${FASTAPI_IMPORT}\n@app.on_event("startup")\ndef configure():\n    global Depends\n    ${LOCAL_IMPORT}\ndef route():\n    return Depends(get_db)`,
        false
      ]
    ])
  )(
    'applies function writes only where the function runs for $label ($ending)',
    async ({ code, expected }) => {
      expect(
        (await detectPythonConventions(code)).some(({ name }) => name === 'FastAPI Depends()')
      ).toBe(expected);
    }
  );

  it.each([
    [
      'decorators',
      `${FASTAPI_IMPORT}\ndef shadow():\n    global Depends\n    ${LOCAL_IMPORT}\n@Depends(get_db)\ndef route():\n    pass\nshadow()`
    ],
    [
      'if/else',
      `${FASTAPI_IMPORT}\ndef shadow():\n    global Depends\n    ${LOCAL_IMPORT}\nif flag:\n    shadow()\nelse:\n    ${DI_CALL}`
    ],
    [
      '__init_subclass__',
      `${FASTAPI_IMPORT}\nclass Base:\n    def __init_subclass__(cls):\n        global Depends\n        ${LOCAL_IMPORT}\nclass Child(Base):\n    pass\n${ROUTE_DEFAULT}`
    ],
    [
      'asyncio.run',
      `import asyncio\nasync def load():\n    global Depends\n    ${FASTAPI_IMPORT}\n${LOCAL_IMPORT}\nasyncio.run(load())\n${ROUTE_DEFAULT}`
    ]
  ])('keeps master detection for %s alongside an over-depth function', async (_label, code) => {
    expect(await detectPythonConventions(code)).toEqual([DEPENDS_PATTERN]);

    const overflow = ['def finish():\n    pass', pythonCallChain(501, 'finish'), 'chain_0()'];
    expect(await detectPythonConventions([...overflow, code].join('\n'))).toEqual([
      DEPENDS_PATTERN
    ]);
  });

  it('bounds replay fan-out and keeps the global shadow applied by the callee', async () => {
    const functions = Array.from({ length: 22 }, (_, index) => {
      const callee = index === 0 ? 'leaf' : `f${index - 1}`;
      return `def f${index}():\n    ${callee}()\n    ${callee}()`;
    });
    const code = [
      FASTAPI_IMPORT,
      `def leaf():\n    global Depends\n    ${LOCAL_IMPORT}`,
      ...functions,
      `f${functions.length - 1}()`,
      ROUTE_DEFAULT
    ].join('\n');

    const started = performance.now();
    const patterns = await detectPythonConventions(code);
    const elapsed = performance.now() - started;

    expect(patterns).toEqual([]);
    expect(elapsed).toBeLessThan(2000);
  }, 60_000);

  it('keeps module source order when a call chain is too deep to replay', async () => {
    const chain = pythonCallChain(5_000, 'get_engine');
    const engineWrite = '_engine = None\ndef get_engine():\n    global _engine\n    _engine = 1';
    const dependsWrite = `def get_engine():\n    global Depends\n    ${LOCAL_IMPORT}`;

    const beforeDefault = [FASTAPI_IMPORT, engineWrite, chain, 'chain_0()', ROUTE_DEFAULT];
    expect(await detectPythonConventions(beforeDefault.join('\n'))).toEqual([DEPENDS_PATTERN]);

    const afterDefault = [FASTAPI_IMPORT, dependsWrite, chain, ROUTE_DEFAULT, 'chain_0()'];
    expect(await detectPythonConventions(afterDefault.join('\n'))).toEqual([DEPENDS_PATTERN]);
  }, 60_000);

  it('keeps module and sibling analysis when a called function exceeds the depth limit', async () => {
    const chain = pythonCallChain(501, 'finish');
    const source = [
      FASTAPI_IMPORT,
      'def finish():\n    pass',
      chain,
      'def oversized():\n    chain_0()',
      'def caller():\n    oversized()',
      `def unrelated():\n    global Depends\n    ${LOCAL_IMPORT}`,
      'caller()',
      ROUTE_DEFAULT
    ].join('\n');

    expect(await detectPythonConventions(source)).toEqual([DEPENDS_PATTERN]);
    const { metadata } = await new GenericAnalyzer().analyze('/repo/routes.py', source);
    expect(metadata.detectedPatterns).toEqual([DEPENDS_PATTERN]);
    expect(metadata.pythonConventionDiagnostics).toEqual([
      expect.objectContaining({ code: 'fastapi-replay-limit', limit: 'depth', line: 1000 })
    ]);
  });

  it.each([
    [LOCAL_IMPORT, FASTAPI_IMPORT, [DEPENDS_PATTERN]],
    [FASTAPI_IMPORT, LOCAL_IMPORT, undefined]
  ])(
    'replays an overflowing callee’s global write after %s',
    async (initial, write, expected) => {
      const source = [
        initial,
        'def oversized():',
        '    global Depends',
        '    n = 0\n'.repeat(50_001).trimEnd(),
        `    ${write}`,
        'oversized()',
        ROUTE_DEFAULT
      ].join('\n');

      const { metadata } = await new GenericAnalyzer().analyze('/repo/routes.py', source);
      expect(metadata.detectedPatterns).toEqual(expected);
      expect(metadata.pythonConventionDiagnostics).toEqual([
        expect.objectContaining({ code: 'fastapi-replay-limit', limit: 'events', line: 2 })
      ]);
    },
    60_000
  );

  it('runs the caller and its next callee after an oversized callee', async () => {
    const source = [
      LOCAL_IMPORT,
      'def oversized():',
      '    n = 0\n'.repeat(50_001).trimEnd(),
      'def install():',
      '    global Depends',
      `    ${FASTAPI_IMPORT}`,
      'def caller():',
      '    oversized()',
      '    install()',
      'caller()',
      ROUTE_DEFAULT
    ].join('\n');

    expect(await detectPythonConventions(source)).toEqual([DEPENDS_PATTERN]);
  }, 60_000);

  it.each([
    [
      'a binary call tree',
      [
        'def f0(): pass',
        ...Array.from({ length: 14 }, (_, index) => `def f${index + 1}(): f${index}(); f${index}()`)
      ].join('\n'),
      'f14'
    ],
    ['49,996 local assignments', `def big():\n${'    n = 0\n'.repeat(49_996).trimEnd()}`, 'big']
  ])(
    'replays a sibling’s nested global write after %s',
    async (_label, largeSibling, callee) => {
      const source = [
        LOCAL_IMPORT,
        largeSibling,
        'def install():',
        '    global Depends',
        `    ${FASTAPI_IMPORT}`,
        'def small(): install()',
        `def outer(): ${callee}(); small()`,
        'outer()',
        'def route(db=Depends()): pass'
      ].join('\n');

      const { metadata } = await new GenericAnalyzer().analyze('/repo/routes.py', source);
      expect(metadata.detectedPatterns).toEqual([DEPENDS_PATTERN]);
      expect(metadata.pythonConventionDiagnostics).toBeUndefined();
    },
    60_000
  );

  it('preserves nonlocal call order in the caller after a deep callee', async () => {
    const factory = [
      'def factory():',
      `    ${LOCAL_IMPORT}`,
      '    def install():',
      '        nonlocal Depends',
      `        ${FASTAPI_IMPORT}`,
      '    chain_0()',
      '    def route(db=Depends(get_db)):',
      '        return db',
      '    return route'
    ].join('\n');
    const source = (length: number) =>
      ['def finish():\n    pass', pythonCallChain(length, 'finish'), factory].join('\n');

    expect(await detectPythonConventions(source(2))).toEqual([]);
    expect(await detectPythonConventions(source(501))).toEqual([]);
  });

  it.each(
    withPythonLineEndings([
      ['a module annotation', `${FASTAPI_IMPORT}\nDepends: Callable\n${ROUTE_DEFAULT}`, true],
      [
        'a class annotation',
        `${FASTAPI_IMPORT}\nclass Routes:\n    Depends: Callable\n    ${DI_CALL}`,
        true
      ],
      [
        'an unassigned function local',
        `${FASTAPI_IMPORT}\ndef helper():\n    Depends: Callable\n    return Depends(get_db)`,
        false
      ],
      [
        'a module annotation with a value',
        `${FASTAPI_IMPORT}\nDepends: Callable = wrapper\n${ROUTE_DEFAULT}`,
        false
      ],
      [
        'a class annotation with a value',
        `${FASTAPI_IMPORT}\nclass Routes:\n    Depends: Callable = wrapper\n    ${DI_CALL}`,
        false
      ]
    ])
  )(
    'keeps the existing binding after an annotation without a value for $label ($ending)',
    async ({ code, expected }) => {
      expect(
        (await detectPythonConventions(code)).some(({ name }) => name === 'FastAPI Depends()')
      ).toBe(expected);
    }
  );

  it.each(
    withPythonLineEndings([
      [
        'local import',
        `${FASTAPI_IMPORT}\n\ndef helper():\n    ${LOCAL_IMPORT}\n    return Depends(get_db)`,
        false
      ],
      [
        'conditional import',
        `${FASTAPI_IMPORT}\nif True:\n    ${LOCAL_IMPORT}\n\n${ROUTE_DEFAULT}`,
        false
      ],
      [
        'annotation before a shadowed function',
        `from typing import Annotated\n${FASTAPI_IMPORT}\n\n${ROUTE_ANNOTATION}\n\ndef helper():\n    ${LOCAL_IMPORT}\n    return Depends(get_db)`,
        true
      ],
      [
        'enclosing function import',
        `def outer():\n    ${FASTAPI_IMPORT}\n    def inner():\n        return Depends(get_db)\n    return inner()`,
        true
      ],
      [
        'enclosing function shadow',
        `${FASTAPI_IMPORT}\ndef outer():\n    ${LOCAL_IMPORT}\n    def inner():\n        return Depends(get_db)\n    return inner()`,
        false
      ],
      [
        'class shadow outside method scope',
        `${FASTAPI_IMPORT}\nclass Routes:\n    ${LOCAL_IMPORT}\n    def route(self):\n        return Depends(get_db)`,
        true
      ],
      [
        'class body shadow',
        `${FASTAPI_IMPORT}\nclass Routes:\n    ${LOCAL_IMPORT}\n    ${DI_CALL}`,
        false
      ],
      [
        'annotation before an unrelated reference',
        `from typing import Annotated\n${FASTAPI_IMPORT}\n${ROUTE_ANNOTATION}\ndef helper():\n    ${LOCAL_IMPORT}\n    return Depends`,
        true
      ],
      ['annotation', `from typing import Annotated\n${FASTAPI_IMPORT}\n${ROUTE_ANNOTATION}`, true],
      [
        'local shadow with a string argument',
        `${FASTAPI_IMPORT}\ndef helper():\n    ${LOCAL_IMPORT}\n    return Depends("option")`,
        false
      ],
      [
        'conditional shadow with a string argument',
        `${FASTAPI_IMPORT}\nif True:\n    ${LOCAL_IMPORT}\ndef helper():\n    return Depends("option")`,
        false
      ]
    ])
  )('preserves FastAPI detection for $label ($ending)', async ({ code, expected }) => {
    expect(
      (await detectPythonConventions(code)).some(({ name }) => name === 'FastAPI Depends()')
    ).toBe(expected);
  });

  it('detects FastAPI dependency injection and routers from their use', async () => {
    expect(await detectPythonConventions(ROUTER_MODULE)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' },
      { category: 'routing', name: 'FastAPI APIRouter' }
    ]);
    expect(
      await detectPythonConventions(
        'from fastapi import FastAPI\napp = FastAPI()\napp.include_router(r)'
      )
    ).toEqual([{ category: 'routing', name: 'FastAPI APIRouter' }]);
  });

  it('detects a FastAPI route default with a 1 MiB comment', async () => {
    const expected = [{ category: 'dependencyInjection', name: 'FastAPI Depends()' }];
    expect(await detectPythonConventions([FASTAPI_IMPORT, ROUTE_DEFAULT].join('\n'))).toEqual(
      expected
    );

    const source = [FASTAPI_IMPORT, `# ${'a'.repeat(1024 * 1024)}`, ROUTE_DEFAULT].join('\n');
    expect(Buffer.byteLength(source, 'utf8')).toBe(1_048_651);
    const result = await new GenericAnalyzer().analyze('/repo/routes.py', source);
    expect(result.metadata.detectedPatterns).toEqual(expected);
  });

  it.each(
    withPythonLineEndings([
      ['positional parameter', 'def helper(Depends): return Depends(get_db)', false],
      ['parameter in a Unicode-named function', 'def λ(Depends): return Depends(get_db)', false],
      ['positional-only parameter', 'def helper(Depends, /):\n    return Depends(get_db)', false],
      [
        'keyword-only parameter',
        'def helper(\n    *,\n    Depends: Callable[[DB], DB],\n):\n    return Depends(get_db)',
        false
      ],
      ['parameter with a default', 'def helper(Depends=wrapper): return Depends(get_db)', false],
      [
        'variadic positional parameter',
        'def helper(*Depends: Callable): return Depends(get_db)',
        false
      ],
      ['variadic keyword parameter', 'def helper(**Depends): return Depends(get_db)', false],
      [
        'parameter binding excluded from its own default',
        'def helper(Depends=Depends(get_db)): pass',
        true
      ],
      ['lambda parameter', 'helper = lambda Depends: Depends(get_db)', false],
      [
        'lambda parameter with a longer Unicode name',
        'helper = lambda Dependsπ: Depends(get_db)',
        true
      ],
      ['lambda variadic keyword parameter', 'helper = lambda **Depends: Depends(get_db)', false],
      [
        'lambda binding excluded from its own default',
        'helper = lambda Depends=Depends(get_db): None',
        true
      ],
      [
        'lambda scope ends at an argument boundary',
        'use(lambda Depends: Depends(get_db), Depends(get_db))',
        true
      ],
      [
        'lambda default before a shadowing function parameter',
        'def helper(cb=lambda x, y: (x, y), Depends=wrapper): return Depends(get_db)',
        false
      ]
    ])
  )(
    'keeps FastAPI parameter scope across the parse limit for $label ($ending)',
    async ({ code, expected, ending }) => {
      const newline = ending === 'CRLF' ? '\r\n' : '\n';
      await expectFastApiParseLimitParity(`${FASTAPI_IMPORT}${newline}${code}`, expected, newline);
    }
  );

  it.each(
    withPythonLineEndings([
      ['if', `if use_fastapi: ${FASTAPI_IMPORT}`, true],
      ['elif', `if use_wrapper: pass\nelif use_fastapi: ${FASTAPI_IMPORT}`, true],
      ['else', `if use_wrapper: pass\nelse: ${FASTAPI_IMPORT}`, true],
      ['try', `try: ${FASTAPI_IMPORT}\nexcept ImportError: pass`, true],
      ['except', `try: pass\nexcept ImportError: ${FASTAPI_IMPORT}`, true],
      ['finally', `try: pass\nfinally: ${FASTAPI_IMPORT}`, true],
      ['with', `with configured(options[1:]): ${FASTAPI_IMPORT}`, true],
      ['for', `for entry in entries: ${FASTAPI_IMPORT}`, true],
      ['while', `while use_fastapi: ${FASTAPI_IMPORT}`, true],
      ['if with a lambda condition', `if lambda flag: flag: ${FASTAPI_IMPORT}`, true],
      ['if with an assignment expression', `if enabled := use_fastapi: ${FASTAPI_IMPORT}`, true],
      ['if with a shadowing import', `${FASTAPI_IMPORT}\nif use_wrapper: ${LOCAL_IMPORT}`, false]
    ])
  )(
    'keeps FastAPI inline imports across the parse limit after $label ($ending)',
    async ({ code, expected, ending }) => {
      const newline = ending === 'CRLF' ? '\r\n' : '\n';
      const route = ROUTE_DEFAULT.replaceAll('\n', newline);
      await expectFastApiParseLimitParity(`${code}${newline}${route}`, expected, newline);
    }
  );

  it.each(
    withPythonLineEndings([
      [
        'if suite with an unrelated import',
        `${FASTAPI_IMPORT}\nif cond: import os; ${DI_CALL}`,
        true
      ],
      [
        'function suite with an unrelated import',
        `${FASTAPI_IMPORT}\ndef helper(): import os; return Depends(get_db)`,
        true
      ],
      [
        'if suite with an inline FastAPI import',
        `if use_fastapi: ${FASTAPI_IMPORT}; ${DI_CALL}`,
        true
      ],
      [
        'route default before a sibling else inline import',
        `${FASTAPI_IMPORT}\nif use_fastapi:\n    def route(db=Depends(get_db)): return db\nelse: ${LOCAL_IMPORT}`,
        true
      ],
      [
        'call before a later inline shadowing import',
        `${FASTAPI_IMPORT}\n${DI_CALL}\nif flag: ${LOCAL_IMPORT}`,
        true
      ],
      [
        'call before an inline shadowing import in the same suite',
        `${FASTAPI_IMPORT}\nif flag: ${DI_CALL}; ${LOCAL_IMPORT}`,
        true
      ],
      [
        'call before any FastAPI binding',
        `import fastapi\n${DI_CALL}\nif flag: ${FASTAPI_IMPORT}`,
        false
      ],
      [
        'call in an else arm after a shadowing inline import in the if arm',
        `${FASTAPI_IMPORT}\nif flag: ${LOCAL_IMPORT}\nelse: ${DI_CALL}`,
        true
      ],
      [
        'deferred function call with a later module import',
        `def helper(): return Depends(get_db)\n${FASTAPI_IMPORT}`,
        true
      ],
      [
        'deferred function call with a later inline if import',
        `def route():\n    return Depends(get_db)\nif use_fastapi: ${FASTAPI_IMPORT}`,
        true
      ],
      [
        'deferred lambda call with a later inline if import',
        `fn = lambda: Depends(get_db)\nif use_fastapi: ${FASTAPI_IMPORT}`,
        true
      ],
      [
        'deferred function call with a later inline try import',
        `def route():\n    return Depends(get_db)\ntry: ${FASTAPI_IMPORT}\nexcept ImportError: pass`,
        true
      ],
      [
        'deferred nested function call with a later enclosing inline import',
        `def outer():\n    def inner():\n        return Depends(get_db)\n    if use_fastapi: ${FASTAPI_IMPORT}`,
        true
      ],
      [
        'deferred function call with a later inline shadowing import',
        `${FASTAPI_IMPORT}\ndef route():\n    return Depends(get_db)\nif use_fastapi: ${LOCAL_IMPORT}`,
        false
      ]
    ])
  )(
    'keeps FastAPI detection across the parse limit for $label ($ending)',
    async ({ code, expected, ending }) => {
      const newline = ending === 'CRLF' ? '\r\n' : '\n';
      await expectFastApiParseLimitParity(code, expected, newline);
    }
  );

  it('detects FastAPI promptly after a long masked string in an oversized file', async () => {
    const source = [
      FASTAPI_IMPORT,
      `# ${'a'.repeat(1024 * 1024)}`,
      `blob = render("${'x'.repeat(200_000)}")`,
      ROUTE_DEFAULT
    ].join('\n');
    const analyzer = new GenericAnalyzer();
    const started = performance.now();
    const result = await analyzer.analyze('/repo/routes.py', source);
    const elapsed = performance.now() - started;

    expect(result.metadata.detectedPatterns).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);
    expect(elapsed).toBeLessThan(2_000);
  });

  it('resolves spaced attribute calls in the oversized-file fallback', async () => {
    const source = [
      `# ${'a'.repeat(1024 * 1024)}`,
      FASTAPI_IMPORT,
      'import fastapi as api',
      'db = factory(). Depends(get_db)',
      'other = api.params.other()'
    ].join('\n');

    expect(await detectPythonConventions(source)).toEqual([]);
    expect(await detectPythonConventions(`${source}\ndb = api . params . Depends(get_db)`)).toEqual(
      [{ category: 'dependencyInjection', name: 'FastAPI Depends()' }]
    );
  });

  it('marks a module that declares the primitive itself as its definition', async () => {
    const source = [
      'from fastapi import params',
      '',
      'def Depends(dependency=None, *, use_cache=True):',
      '    return params.Depends(dependency=dependency, use_cache=use_cache)'
    ].join('\n');
    expect(await detectPythonConventions(source)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()', definition: true }
    ]);
    const definition = pythonConventionSnippetPattern('dependencyInjection', 'FastAPI Depends()', {
      definition: true
    });
    expect(source.match(definition!)?.[0].trim()).toBe('def Depends');
  });

  it('requires the framework before trusting a bare name', async () => {
    expect(await detectPythonConventions('def handler(x=Depends(get)):\n    pass')).toEqual([]);
    expect(await detectPythonConventions('from security import Security\ns = Security(1)')).toEqual(
      []
    );
  });

  it('binds FastAPI DI names to their fastapi imports', async () => {
    const aliased = [
      'from fastapi import Depends as Inject, FastAPI',
      '',
      'app = FastAPI()',
      '',
      'def read(db=Inject(get_db)):',
      '    return db'
    ].join('\n');
    expect(await detectPythonConventions(aliased)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);

    const aliasedSecurity = [
      'from fastapi.security import Security as Sec',
      '',
      'def read(user=Sec(checker)):',
      '    return user'
    ].join('\n');
    expect(await detectPythonConventions(aliasedSecurity)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);
  });

  it('does not credit a name bound outside fastapi', async () => {
    const shadowed = [
      'from fastapi import FastAPI',
      'from myapp.security import Security',
      '',
      'app = FastAPI()',
      'security = Security()'
    ].join('\n');
    expect(await detectPythonConventions(shadowed)).toEqual([]);

    expect(
      await detectPythonConventions('from fastapi import FastAPI\n\nhandled = Depends(get_db)')
    ).toEqual([]);

    const rebound = [
      'from fastapi import Security',
      'from myapp.security import Security',
      '',
      'security = Security()'
    ].join('\n');
    expect(await detectPythonConventions(rebound)).toEqual([]);

    const memberCall = 'from fastapi import Depends as Inject\n\nclient.Inject(token)';
    expect(await detectPythonConventions(memberCall)).toEqual([]);
  });

  it.each(['from myapp.params import Depends', 'import myapp.params as Depends'])(
    'preserves a FastAPI binding before the local import %s',
    async (localImport) => {
      const code = [
        'from fastapi import Depends',
        '',
        'def route(db=Depends(get_db)):',
        '    return db',
        '',
        'def helper():',
        `    ${localImport}`,
        '    return Depends'
      ].join('\n');

      expect(await detectPythonConventions(code)).toEqual([
        { category: 'dependencyInjection', name: 'FastAPI Depends()' }
      ]);
    }
  );

  it('resolves FastAPI DI calls against the enclosing scope', async () => {
    const fastApiImport = 'from fastapi import Depends';
    const helper = [
      'def helper():',
      '    from myapp.params import Depends',
      '    return Depends(get_db)'
    ].join('\n');
    const route = 'def route(db=Depends(get_db)):\n    return db';
    const conditionalImport = 'if True:\n    from myapp.params import Depends';

    expect.soft(await detectPythonConventions(`${fastApiImport}\n\n${helper}`)).toEqual([]);
    expect
      .soft(await detectPythonConventions(`${fastApiImport}\n${conditionalImport}\n\n${route}`))
      .toEqual([]);
    expect(await detectPythonConventions(`${fastApiImport}\n\n${route}\n\n${helper}`)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);
  });

  it('detects FastAPI Depends imported inside a router factory', async () => {
    const code = [
      'from myapp.params import Depends',
      '',
      'def make_router():',
      '    from fastapi import APIRouter, Depends',
      '    router = APIRouter()',
      '    @router.get("/")',
      '    def route(db=Depends(get_db)):',
      '        return db',
      '    return router'
    ].join('\n');

    expect(
      (await detectPythonConventions(code)).filter(
        ({ category }) => category === 'dependencyInjection'
      )
    ).toEqual([{ category: 'dependencyInjection', name: 'FastAPI Depends()' }]);
  });

  it('detects FastAPI Security imported inside a function', async () => {
    const code = [
      'import fastapi',
      'from myapp.auth import Security',
      '',
      'def guard(checker):',
      '    from fastapi import Security',
      '    return Security(checker)'
    ].join('\n');

    expect(await detectPythonConventions(code)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);
  });

  it('detects a fallback FastAPI Depends import after ImportError', async () => {
    const code = [
      'import fastapi',
      'try:',
      '    from myapp.compat import Depends',
      'except ImportError:',
      '    from fastapi import Depends',
      '',
      'def route(db=Depends(get_db)):',
      '    return db'
    ].join('\n');

    expect(await detectPythonConventions(code)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);
  });

  it('reads FastAPI imports continued with a backslash', async () => {
    const continued = [
      'from fastapi import APIRouter, \\',
      '    Depends',
      '',
      'def read(db=Depends(get_db)):',
      '    return db'
    ].join('\n');
    expect(await detectPythonConventions(continued)).toContainEqual({
      category: 'dependencyInjection',
      name: 'FastAPI Depends()'
    });
  });

  it('keeps import-bound and attribute-qualified FastAPI DI uses', async () => {
    const bare = 'from fastapi import Depends\n\ndef read(db=Depends(get_db)):\n    return db';
    expect(await detectPythonConventions(bare)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);

    const moduleAttribute = 'import fastapi\n\nread = fastapi.Depends(get_db)';
    expect(await detectPythonConventions(moduleAttribute)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);

    const aliasedModule = 'import fastapi as fa\n\nread = fa.Depends(get_db)';
    expect(await detectPythonConventions(aliasedModule)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);

    const paramsAttribute = 'from fastapi import params\n\nread = params.Depends(get_db)';
    expect(await detectPythonConventions(paramsAttribute)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);

    const packageRelative = [
      'from fastapi import params',
      'from .params import Depends',
      'from . import security',
      '',
      'def read(db=Depends(get_db)):',
      '    return security.Security(db)'
    ].join('\n');
    expect(await detectPythonConventions(packageRelative)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);

    const starImport = 'from fastapi import *\n\nread = Depends(get_db)';
    expect(await detectPythonConventions(starImport)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);
  });

  it('ignores docstrings, strings and comments', async () => {
    const documentedOnly = [
      '"""Example:',
      '',
      'from fastapi import APIRouter, Depends',
      '',
      'def Depends(dependency=None):',
      '    ...',
      'router = APIRouter()',
      '"""',
      "HELP = 'use Depends(get_db) from fastapi'",
      '# app.include_router(router)  # fastapi',
      'def helper():',
      '    return None'
    ].join('\n');
    expect(await detectPythonConventions(documentedOnly)).toEqual([]);

    // A real use stays a use: the quoted `def Depends` does not make it a definition.
    expect(await detectPythonConventions(`${documentedOnly}\n${ROUTER_MODULE}`)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' },
      { category: 'routing', name: 'FastAPI APIRouter' }
    ]);
  });

  it('does not end a triple-quoted string at an escaped triple quote', async () => {
    const escapedDocstring = [
      'from fastapi import FastAPI',
      '',
      'HELP = """Use \\""" to escape a quote.',
      '',
      'router = APIRouter()',
      '"""',
      '',
      'app = FastAPI()'
    ].join('\n');
    expect(await detectPythonConventions(escapedDocstring)).toEqual([]);

    const escapedSingleQuotedDocstring = [
      'from fastapi import FastAPI',
      '',
      "HELP = '''Use \\''' to escape a quote.",
      '',
      'router = APIRouter()',
      "'''",
      '',
      'app = FastAPI()'
    ].join('\n');
    expect(await detectPythonConventions(escapedSingleQuotedDocstring)).toEqual([]);
  });

  it('covers Flask blueprints and Django URLconfs', async () => {
    expect(
      await detectPythonConventions('from flask import Blueprint\nbp = Blueprint("api", __name__)')
    ).toEqual([{ category: 'routing', name: 'Flask Blueprint' }]);
    expect(
      await detectPythonConventions('from django.urls import path\nurlpatterns = [path("", view)]')
    ).toEqual([{ category: 'routing', name: 'Django URLconf' }]);
  });

  it('is reported by the generic analyzer for Python files only', async () => {
    const analyzer = new GenericAnalyzer();
    const python = await analyzer.analyze('/repo/app/routers/items.py', ROUTER_MODULE);
    expect(python.metadata.detectedPatterns).toEqual(await detectPythonConventions(ROUTER_MODULE));
    expect(python.metadata.pythonConventionDiagnostics).toBeUndefined();
    const javascript = await analyzer.analyze(
      '/repo/app/routes.js',
      '// fastapi docs: router = APIRouter()\nexport const x = 1;'
    );
    expect(javascript.metadata.detectedPatterns).toBeUndefined();
  });
});

it('returns ranked Python exemplars from get_team_patterns after indexing', async () => {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), 'cbc-python-conventions-'));
  try {
    await mkdir(path.join(rootPath, 'app', 'routers'), { recursive: true });
    await writeFile(
      path.join(rootPath, 'app', 'deps.py'),
      'from fastapi import Depends\n\ndef get_session():\n    return {}\n'
    );
    await writeFile(path.join(rootPath, 'app', 'routers', 'items.py'), ROUTER_MODULE);
    await writeFile(
      path.join(rootPath, 'app', 'main.py'),
      [
        'from fastapi import FastAPI',
        'from app.routers import items',
        '',
        'app = FastAPI()',
        'app.include_router(items.router)'
      ].join('\n')
    );

    await new CodebaseIndexer({ rootPath, config: { skipEmbedding: true } }).index();
    const paths = await resolveProjectPaths(rootPath);
    const ctx: ToolContext = {
      rootPath,
      paths,
      indexState: { status: 'ready' },
      performIndexing: () => undefined
    };

    const di = JSON.parse((await getTeamPatterns({ category: 'di' }, ctx)).content![0].text);
    expect(di.patterns.dependencyInjection.primary.name).toBe('FastAPI Depends()');
    expect(di.results).toEqual([
      {
        file: 'app/routers/items.py',
        category: 'dependencyInjection',
        pattern: 'FastAPI Depends()'
      }
    ]);

    const all = JSON.parse((await getTeamPatterns({ category: 'all' }, ctx)).content![0].text);
    expect(all.results.map(({ file }: { file: string }) => file)).toEqual(
      expect.arrayContaining(['app/main.py', 'app/routers/items.py'])
    );
  } finally {
    await rmWithRetries(rootPath);
  }
});

it.each(['fresh index', 'pre-#235 stored snippet'])(
  'bounds the indexed pattern snippet around a match in an 8 MiB line (%s)',
  async (fixture) => {
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'cbc-python-long-snippet-'));
    const maxFileSize = 8 * 1024 * 1024;
    const prefix = `if ready: ${FASTAPI_IMPORT}; before = "`;
    const middle = `"; ${DI_CALL}; after = "`;
    const suffix = '"';
    const source = [
      prefix,
      'a'.repeat(maxFileSize / 2),
      middle,
      'b'.repeat(maxFileSize / 2 - prefix.length - middle.length - suffix.length),
      suffix
    ].join('');

    try {
      expect(Buffer.byteLength(source, 'utf8')).toBe(maxFileSize);
      await writeFile(path.join(rootPath, 'routes.py'), source);
      const options = {
        rootPath,
        config: { skipEmbedding: true, parsing: { maxFileSize } }
      };
      await new CodebaseIndexer(options).index();
      if (fixture === 'pre-#235 stored snippet') {
        const intelPath = await resolveIndexArtifact(rootPath, 'intelligence.json');
        const intel = JSON.parse(await readFile(intelPath, 'utf8')) as IntelligenceData;
        const example = intel.patterns?.dependencyInjection?.primary?.canonicalExample;
        if (!example) throw new Error('Expected the indexed FastAPI example');
        example.snippet = source;
        await writeFile(intelPath, JSON.stringify(intel));
        for (const metaPath of [
          path.join(rootPath, CODEBASE_CONTEXT_DIRNAME, INDEX_META_FILENAME),
          path.join(path.dirname(intelPath), INDEX_META_FILENAME)
        ]) {
          const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
          delete meta.indexingInputs;
          await writeFile(metaPath, JSON.stringify(meta));
        }
        await new CodebaseIndexer({ ...options, incrementalOnly: true }).index();
      }
      const ctx: ToolContext = {
        rootPath,
        paths: await resolveProjectPaths(rootPath),
        indexState: { status: 'ready' },
        performIndexing: () => undefined
      };

      const response = (await getTeamPatterns({ category: 'di' }, ctx)).content![0].text;
      const { patterns, results } = JSON.parse(response) as Pick<PatternResponse, 'results'> & {
        patterns?: PatternsData;
      };
      const snippet = patterns?.dependencyInjection?.primary?.canonicalExample?.snippet;
      expect(results).toEqual([
        { file: 'routes.py', category: 'dependencyInjection', pattern: 'FastAPI Depends()' }
      ]);
      expect(snippet?.length).toBeLessThanOrEqual(400);
      expect(snippet).toMatch(/^….*db = Depends\(get_db\).*…$/);
      expect(Buffer.byteLength(response, 'utf8')).toBeLessThan(2048);
    } finally {
      await rmWithRetries(rootPath);
    }
  }
);
