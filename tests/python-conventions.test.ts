import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';
import {
  detectPythonConventions,
  pythonConventionSnippetPattern
} from '../src/analyzers/generic/python-conventions.js';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { resolveProjectPaths } from '../src/project-state.js';
import { handle as getTeamPatterns } from '../src/tools/get-team-patterns.js';
import type { ToolContext } from '../src/tools/types.js';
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

describe('detectPythonConventions', () => {
  it('detects FastAPI dependency injection and routers from their use', () => {
    expect(detectPythonConventions(ROUTER_MODULE)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' },
      { category: 'routing', name: 'FastAPI APIRouter' }
    ]);
    expect(
      detectPythonConventions('from fastapi import FastAPI\napp = FastAPI()\napp.include_router(r)')
    ).toEqual([{ category: 'routing', name: 'FastAPI APIRouter' }]);
  });

  it('marks a module that declares the primitive itself as its definition', () => {
    const source = [
      'from fastapi import params',
      '',
      'def Depends(dependency=None, *, use_cache=True):',
      '    return params.Depends(dependency=dependency, use_cache=use_cache)'
    ].join('\n');
    expect(detectPythonConventions(source)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()', definition: true }
    ]);
    const definition = pythonConventionSnippetPattern('dependencyInjection', 'FastAPI Depends()', {
      definition: true
    });
    expect(source.match(definition!)?.[0].trim()).toBe('def Depends');
  });

  it('requires the framework before trusting a bare name', () => {
    expect(detectPythonConventions('def handler(x=Depends(get)):\n    pass')).toEqual([]);
    expect(detectPythonConventions('from security import Security\ns = Security(1)')).toEqual([]);
  });

  it('binds FastAPI DI names to their fastapi imports', () => {
    const aliased = [
      'from fastapi import Depends as Inject, FastAPI',
      '',
      'app = FastAPI()',
      '',
      'def read(db=Inject(get_db)):',
      '    return db'
    ].join('\n');
    expect(detectPythonConventions(aliased)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);

    const aliasedSecurity = [
      'from fastapi.security import Security as Sec',
      '',
      'def read(user=Sec(checker)):',
      '    return user'
    ].join('\n');
    expect(detectPythonConventions(aliasedSecurity)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);
  });

  it('does not credit a name bound outside fastapi', () => {
    const shadowed = [
      'from fastapi import FastAPI',
      'from myapp.security import Security',
      '',
      'app = FastAPI()',
      'security = Security()'
    ].join('\n');
    expect(detectPythonConventions(shadowed)).toEqual([]);

    expect(
      detectPythonConventions('from fastapi import FastAPI\n\nhandled = Depends(get_db)')
    ).toEqual([]);

    const rebound = [
      'from fastapi import Security',
      'from myapp.security import Security',
      '',
      'security = Security()'
    ].join('\n');
    expect(detectPythonConventions(rebound)).toEqual([]);

    const memberCall = 'from fastapi import Depends as Inject\n\nclient.Inject(token)';
    expect(detectPythonConventions(memberCall)).toEqual([]);
  });

  it.each(['from myapp.params import Depends', 'import myapp.params as Depends'])(
    'preserves a FastAPI binding before the local import %s',
    (localImport) => {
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

      expect(detectPythonConventions(code)).toEqual([
        { category: 'dependencyInjection', name: 'FastAPI Depends()' }
      ]);
    }
  );

  it('resolves FastAPI DI calls against the enclosing scope', () => {
    const fastApiImport = 'from fastapi import Depends';
    const helper = [
      'def helper():',
      '    from myapp.params import Depends',
      '    return Depends(get_db)'
    ].join('\n');
    const route = 'def route(db=Depends(get_db)):\n    return db';
    const conditionalImport = 'if True:\n    from myapp.params import Depends';

    expect.soft(detectPythonConventions(`${fastApiImport}\n\n${helper}`)).toEqual([]);
    expect
      .soft(detectPythonConventions(`${fastApiImport}\n${conditionalImport}\n\n${route}`))
      .toEqual([]);
    expect(detectPythonConventions(`${fastApiImport}\n\n${route}\n\n${helper}`)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);
  });

  it('detects FastAPI Depends imported inside a router factory', () => {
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
      detectPythonConventions(code).filter(({ category }) => category === 'dependencyInjection')
    ).toEqual([{ category: 'dependencyInjection', name: 'FastAPI Depends()' }]);
  });

  it('detects FastAPI Security imported inside a function', () => {
    const code = [
      'import fastapi',
      'from myapp.auth import Security',
      '',
      'def guard(checker):',
      '    from fastapi import Security',
      '    return Security(checker)'
    ].join('\n');

    expect(detectPythonConventions(code)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);
  });

  it('detects a fallback FastAPI Depends import after ImportError', () => {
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

    expect(detectPythonConventions(code)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);
  });

  it('reads FastAPI imports continued with a backslash', () => {
    const continued = [
      'from fastapi import APIRouter, \\',
      '    Depends',
      '',
      'def read(db=Depends(get_db)):',
      '    return db'
    ].join('\n');
    expect(detectPythonConventions(continued)).toContainEqual({
      category: 'dependencyInjection',
      name: 'FastAPI Depends()'
    });
  });

  it('keeps import-bound and attribute-qualified FastAPI DI uses', () => {
    const bare = 'from fastapi import Depends\n\ndef read(db=Depends(get_db)):\n    return db';
    expect(detectPythonConventions(bare)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);

    const moduleAttribute = 'import fastapi\n\nread = fastapi.Depends(get_db)';
    expect(detectPythonConventions(moduleAttribute)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);

    const aliasedModule = 'import fastapi as fa\n\nread = fa.Depends(get_db)';
    expect(detectPythonConventions(aliasedModule)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);

    const paramsAttribute = 'from fastapi import params\n\nread = params.Depends(get_db)';
    expect(detectPythonConventions(paramsAttribute)).toEqual([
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
    expect(detectPythonConventions(packageRelative)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);

    const starImport = 'from fastapi import *\n\nread = Depends(get_db)';
    expect(detectPythonConventions(starImport)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' }
    ]);
  });

  it('ignores docstrings, strings and comments', () => {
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
    expect(detectPythonConventions(documentedOnly)).toEqual([]);

    // A real use stays a use: the quoted `def Depends` does not make it a definition.
    expect(detectPythonConventions(`${documentedOnly}\n${ROUTER_MODULE}`)).toEqual([
      { category: 'dependencyInjection', name: 'FastAPI Depends()' },
      { category: 'routing', name: 'FastAPI APIRouter' }
    ]);
  });

  it('does not end a triple-quoted string at an escaped triple quote', () => {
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
    expect(detectPythonConventions(escapedDocstring)).toEqual([]);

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
    expect(detectPythonConventions(escapedSingleQuotedDocstring)).toEqual([]);
  });

  it('covers Flask blueprints and Django URLconfs', () => {
    expect(
      detectPythonConventions('from flask import Blueprint\nbp = Blueprint("api", __name__)')
    ).toEqual([{ category: 'routing', name: 'Flask Blueprint' }]);
    expect(
      detectPythonConventions('from django.urls import path\nurlpatterns = [path("", view)]')
    ).toEqual([{ category: 'routing', name: 'Django URLconf' }]);
  });

  it('is reported by the generic analyzer for Python files only', async () => {
    const analyzer = new GenericAnalyzer();
    const python = await analyzer.analyze('/repo/app/routers/items.py', ROUTER_MODULE);
    expect(python.metadata.detectedPatterns).toEqual(detectPythonConventions(ROUTER_MODULE));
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
