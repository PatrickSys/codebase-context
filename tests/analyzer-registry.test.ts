import { describe, it, expect, vi } from 'vitest';
import { analyzerRegistry, AnalyzerRegistry } from '../src/core/analyzer-registry';
import { AngularAnalyzer } from '../src/analyzers/angular/index';
import { NextJsAnalyzer } from '../src/analyzers/nextjs/index';
import { NestJsAnalyzer } from '../src/analyzers/nestjs/index';
import { ReactAnalyzer } from '../src/analyzers/react/index';
import { GenericAnalyzer } from '../src/analyzers/generic/index';
import angularRoutingFixture from './fixtures/angular-routing-regressions.json';
import { createHash } from 'node:crypto';
import path from 'node:path';
import angularDeclarationFixture from './fixtures/angular-declaration-source-facts.json';
import * as treeSitter from '../src/utils/tree-sitter';
import * as astChunker from '../src/utils/ast-chunker';
import { createChunksFromCode } from '../src/utils/chunking';

describe('frozen Angular declaration representation', () => {
  for (const fixture of angularDeclarationFixture.cases) {
    it(`preserves source facts: ${fixture.id}`, async () => {
      const registry = new AnalyzerRegistry();
      const angular = new AngularAnalyzer();
      registry.register(angular);
      registry.register(new GenericAnalyzer());
      const filePath = `/virtual/${fixture.filePath}`;
      expect(registry.findAnalyzer(filePath, fixture.source)?.name).toBe(fixture.expectedAnalyzer);
      if (!('declarations' in fixture) || !fixture.declarations) {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const result = await angular.analyze(filePath, fixture.source, {
            includeScopePrefix: false
          });
          expect(result.chunks.length).toBeGreaterThan(0);
          expect(result.chunks.some((chunk) => chunk.metadata.symbolAware === true)).toBe(false);
        } finally {
          warn.mockRestore();
        }
        return;
      }
      const result = await registry.analyzeFile(filePath, fixture.source, {
        includeScopePrefix: false
      });
      expect(result).not.toBeNull();
      const chunks = result!.chunks;
      for (const fact of fixture.declarations) {
        const witnesses = chunks.filter(
          (chunk) =>
            JSON.stringify(chunk.metadata.symbolPath) === JSON.stringify(fact.ownerChain) &&
            chunk.metadata.symbolName === fact.name
        );
        expect(witnesses, `${fixture.id}/${fact.ownerChain.join('.')}`).toHaveLength(1);
        expect(witnesses[0].content).toBe(fact.declaration);
        expect(witnesses[0].startLine).toBe(fact.startLine);
        expect(witnesses[0].endLine).toBe(fact.endLine);
        expect(witnesses[0].metadata.parentSymbol).toBe(fact.ownerChain.at(-2));
        expect(witnesses[0].metadata.componentName).toBe(fact.name);
        expect(witnesses[0].metadata.symbolAware).toBe(true);
        if (fixture.expectedAnalyzer === 'angular' && fact.kind === 'method') {
          expect(witnesses[0].metadata.complexity).toBeUndefined();
        }
      }
      let cursor = 0;
      for (const chunk of chunks) {
        const start = fixture.source.indexOf(chunk.content, cursor);
        expect(start, `${fixture.id}: exact ordered raw fragment`).toBeGreaterThanOrEqual(cursor);
        cursor = start + chunk.content.length;
      }
      expect(chunks.map((chunk) => chunk.content.replace(/\s/g, '')).join('')).toBe(
        fixture.source.replace(/\s/g, '')
      );
      if ('forbiddenDeclarationNames' in fixture && fixture.forbiddenDeclarationNames) {
        for (const chunk of chunks) {
          expect(fixture.forbiddenDeclarationNames).not.toContain(
            chunk.metadata.symbolPath?.at(-1)
          );
        }
      }
      if ('components' in fixture && fixture.components) {
        for (const expected of fixture.components) {
          const component = result!.components.find((entry) => entry.name === expected.name);
          expect(component).toBeDefined();
          expect(component!.componentType).toBe(expected.componentType);
          for (const field of [
            'selector',
            'providedIn',
            'isStandalone',
            'inputs',
            'outputs'
          ] as const) {
            if (field in expected) expect(component!.metadata[field]).toEqual(expected[field]);
          }
          if ('lifecycle' in expected) expect(component!.lifecycle).toEqual(expected.lifecycle);
          if ('dependencies' in expected)
            expect(component!.dependencies).toEqual(expected.dependencies);
          if ('requiredTags' in expected && expected.requiredTags) {
            const owned = chunks.filter(
              (chunk) => chunk.metadata.symbolPath?.[0] === expected.name
            );
            expect(owned.length).toBeGreaterThan(0);
            for (const chunk of owned) {
              expect(chunk.tags).toEqual(expect.arrayContaining(expected.requiredTags));
              expect(chunk.componentType).toBe(expected.componentType);
              if ('dependencies' in expected)
                expect(chunk.dependencies).toEqual(expected.dependencies);
            }
          }
        }
      }
      if ('noSpecializedClassMetadataFor' in fixture && fixture.noSpecializedClassMetadataFor) {
        for (const owner of fixture.noSpecializedClassMetadataFor) {
          const unrelated = chunks.filter((chunk) => chunk.metadata.symbolPath?.[0] === owner[0]);
          expect(unrelated.length).toBeGreaterThan(0);
          for (const chunk of unrelated) {
            expect(chunk.componentType).toBeUndefined();
            expect(chunk.metadata.componentType).toBeUndefined();
            expect(chunk.metadata.lifecycle).toBeUndefined();
            expect(chunk.tags).not.toContain('injectable');
            expect(chunk.tags).not.toContain('component');
          }
        }
      }
      if ('fileMetadata' in fixture && fixture.fileMetadata) {
        expect(result!.metadata).toMatchObject(fixture.fileMetadata);
      }
      if ('fileDependencies' in fixture && fixture.fileDependencies) {
        expect(result!.dependencies.map((entry) => entry.name)).toEqual(fixture.fileDependencies);
      }
    });
  }

  for (const control of angularDeclarationFixture.fallbackControls) {
    it(`retains legacy fallback: ${control.id}`, async () => {
      const base = angularDeclarationFixture.cases.find(
        (entry) => entry.id === 'specialized-class-preservation'
      )!;
      const source =
        ('prefix' in control && control.prefix
          ? control.prefix.text.repeat(control.prefix.repeat)
          : '') + base.source;
      const filePath = `/virtual/${base.filePath}`;
      const extraction = vi.spyOn(treeSitter, 'extractTreeSitterSymbols');
      const chunking = vi.spyOn(astChunker, 'createASTAlignedChunks');
      if (control.id === 'parser-unavailable') extraction.mockResolvedValue(null);
      if (control.id === 'parser-empty')
        extraction.mockResolvedValue({ grammarFile: 'typescript.wasm', symbols: [] });
      if (control.id === 'parser-throws') extraction.mockRejectedValue(new Error('unavailable'));
      if (control.id === 'chunker-throws')
        chunking.mockImplementation(() => {
          throw new Error('chunking failed');
        });
      try {
        const analyzer = new AngularAnalyzer();
        if (control.id === 'unsupported-extension') {
          const result = await analyzer.analyze(control.filePath!, control.source!);
          expect(result.language).toBe('unknown');
          expect(result.components).toEqual([]);
          expect(result.chunks).toEqual([]);
          return;
        }
        const result = await analyzer.analyze(filePath, source, { includeScopePrefix: false });
        const legacy = await createChunksFromCode(
          source,
          filePath,
          path.relative(process.cwd(), filePath),
          'typescript',
          result.components,
          {
            framework: 'angular',
            layer: result.metadata.layer,
            statePattern: result.metadata.statePattern,
            dependencies: result.dependencies.map((entry) => entry.name),
            modernPatterns: result.metadata.modernPatterns
          }
        );
        const withoutIds = (entries: typeof legacy) =>
          entries.map(({ id: _id, ...entry }) => entry);
        expect(withoutIds(result.chunks)).toEqual(withoutIds(legacy));
        expect(
          result.chunks.every(
            (chunk) =>
              chunk.metadata.symbolAware !== true && chunk.metadata.chunkStrategy !== 'ast-aligned'
          )
        ).toBe(true);
        if (control.id === 'line-ceiling' || control.id === 'byte-ceiling')
          expect(extraction).not.toHaveBeenCalled();
      } finally {
        extraction.mockRestore();
        chunking.mockRestore();
      }
    });
  }
});

// Register default analyzers
analyzerRegistry.register(new AngularAnalyzer());
analyzerRegistry.register(new NextJsAnalyzer());
analyzerRegistry.register(new NestJsAnalyzer());
analyzerRegistry.register(new ReactAnalyzer());
analyzerRegistry.register(new GenericAnalyzer());

describe('frozen Angular-local routing source facts', () => {
  const registry = new AnalyzerRegistry();
  const angular = new AngularAnalyzer();
  registry.register(angular);
  registry.register(new NextJsAnalyzer());
  registry.register(new NestJsAnalyzer());
  registry.register(new ReactAnalyzer());
  registry.register(new GenericAnalyzer());

  for (const fixture of angularRoutingFixture.cases) {
    it(`routes according to actual source evidence: ${fixture.id}`, async () => {
      const filePath = `/virtual/${fixture.filePath}`;
      expect(angular.canAnalyze(filePath, fixture.source)).toBe(fixture.expectedAngularEligible);
      expect(registry.findAnalyzer(filePath, fixture.source)?.name).toBe(fixture.expectedAnalyzer);
      if ('origin' in fixture && fixture.origin) {
        expect(createHash('sha256').update(fixture.source, 'utf8').digest('hex')).toBe(
          fixture.origin.sourceSha256
        );
      }
      if ('expectedSourceSymbols' in fixture && fixture.expectedSourceSymbols) {
        const result = await registry.analyzeFile(filePath, fixture.source, {
          includeScopePrefix: false
        });
        expect(result?.metadata.analyzer).toBe('generic');
        expect(result?.metadata.chunkStrategy).toBe('ast-aligned');
        for (const name of fixture.expectedSourceSymbols) {
          const symbol = result?.chunks.find((chunk) => chunk.metadata.symbolName === name);
          expect(symbol, name).toBeDefined();
          expect(symbol!.metadata.symbolAware).toBe(true);
          expect(symbol!.metadata.symbolPath).toContain(name);
          expect(fixture.source).toContain(symbol!.content);
          expect(symbol!.startLine).toBeGreaterThanOrEqual(1);
          expect(symbol!.endLine).toBeLessThanOrEqual(fixture.source.split('\n').length);
        }
      }
    });
  }
});

describe('AnalyzerRegistry', () => {
  describe('missing analyzer logging', () => {
    it('should stay quiet by default when no analyzer matches', async () => {
      const registry = new AnalyzerRegistry();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const priorDebug = process.env.CODEBASE_CONTEXT_DEBUG;
      delete process.env.CODEBASE_CONTEXT_DEBUG;

      try {
        const result = await registry.analyzeFile('file.unknown', 'content');
        expect(result).toBeNull();
        expect(warnSpy).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        if (priorDebug === undefined) {
          delete process.env.CODEBASE_CONTEXT_DEBUG;
        } else {
          process.env.CODEBASE_CONTEXT_DEBUG = priorDebug;
        }
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  describe('getAll', () => {
    it('should return analyzers sorted by priority (highest first)', () => {
      const analyzers = analyzerRegistry.getAll();

      for (let i = 1; i < analyzers.length; i++) {
        expect(analyzers[i - 1].priority).toBeGreaterThanOrEqual(analyzers[i].priority);
      }
    });

    it('should include default analyzers (Angular, Next.js, NestJS, React, Generic)', () => {
      const analyzers = analyzerRegistry.getAll();
      const names = analyzers.map((a) => a.name);

      expect(names).toContain('angular');
      expect(names).toContain('nextjs');
      expect(names).toContain('nestjs');
      expect(names).toContain('react');
      expect(names).toContain('generic');
    });
  });

  describe('get', () => {
    it('should return analyzer by name', () => {
      const angular = analyzerRegistry.get('angular');
      expect(angular).toBeDefined();
      expect(angular?.name).toBe('angular');
    });

    it('should return nextjs, nestjs, and react analyzers by name', () => {
      expect(analyzerRegistry.get('nextjs')?.name).toBe('nextjs');
      expect(analyzerRegistry.get('nestjs')?.name).toBe('nestjs');
      expect(analyzerRegistry.get('react')?.name).toBe('react');
    });

    it('should return undefined for unknown analyzer', () => {
      const unknown = analyzerRegistry.get('unknown-analyzer');
      expect(unknown).toBeUndefined();
    });
  });

  describe('priority ordering', () => {
    it('should have Angular higher priority than Generic', () => {
      const angular = analyzerRegistry.get('angular');
      const nextjs = analyzerRegistry.get('nextjs');
      const nestjs = analyzerRegistry.get('nestjs');
      const react = analyzerRegistry.get('react');
      const generic = analyzerRegistry.get('generic');

      expect(angular).toBeDefined();
      expect(nextjs).toBeDefined();
      expect(nestjs).toBeDefined();
      expect(react).toBeDefined();
      expect(generic).toBeDefined();
      expect(angular!.priority).toBeGreaterThan(generic!.priority);
      expect(nestjs!.priority).toBeGreaterThan(angular!.priority);
      expect(nestjs!.priority).toBeGreaterThan(react!.priority);
      expect(nextjs!.priority).toBeGreaterThan(react!.priority);
      expect(react!.priority).toBeGreaterThan(generic!.priority);
    });

    it('should prefer NestJS when framework decorators overlap with Angular', () => {
      const content = `
import { Injectable } from '@nestjs/common';

@Injectable()
export class PaymentsService {}
`;

      expect(
        analyzerRegistry.findAllAnalyzers('/tmp/payments.service.ts', content).map((a) => a.name)
      ).toEqual(['nestjs', 'generic']);
      expect(analyzerRegistry.findAnalyzer('/tmp/payments.service.ts', content)?.name).toBe(
        'nestjs'
      );
    });

    it('selects Generic for plain TypeScript generics and retains symbol-aware definitions', async () => {
      const source = `
interface ProjectConfiguration { targets?: Record<string, unknown> }
const map = new Map<string, ProjectConfiguration>();

export function readTargetDefaultsForTarget(
  project: ProjectConfiguration,
  targetName: string
) {
  return map.get(targetName) ?? project.targets?.[targetName];
}
`;

      expect(analyzerRegistry.findAnalyzer('/tmp/target-defaults.ts', source)?.name).toBe(
        'generic'
      );
      const result = await analyzerRegistry.analyzeFile('/tmp/target-defaults.ts', source);

      expect(result?.metadata.analyzer).toBe('generic');
      expect(
        result?.chunks.some(
          (chunk) =>
            chunk.metadata.symbolName === 'readTargetDefaultsForTarget' &&
            chunk.metadata.symbolAware === true
        )
      ).toBe(true);
    });

    it('preserves quoted names in TypeScript imports and exports', async () => {
      const source = `import { "remote-name" as localName } from 'some-package';
export { localName as "public-name" };`;
      const result = await new GenericAnalyzer().analyze('/tmp/quoted-names.ts', source);

      expect(result.imports).toMatchObject([{ source: 'some-package', imports: ['remote-name'] }]);
      expect(result.exports).toContainEqual({
        name: 'public-name',
        isDefault: false,
        type: 'named'
      });

      const angularResult = await new AngularAnalyzer().analyze('/tmp/quoted-names.ts', source);
      expect(angularResult.imports).toMatchObject([
        { source: 'some-package', imports: ['remote-name'] }
      ]);
    });
  });
});
