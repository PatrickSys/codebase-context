import { expect, it } from 'vitest';
import { AngularAnalyzer } from '../src/analyzers/angular/index.js';

const component = `import { Component, inject, ChangeDetectorRef, signal } from '@angular/core';
@Component({selector:'app-foo',standalone:false,template:'{{ count() }}'})
export class FooComponent {
  cdr = inject(ChangeDetectorRef);
  count = signal(0);
}
`;

it.each(['standalone:false', 'standalone: false', "'standalone' : /* explicit */ false"])(
  'honors %s over standalone inference from inject()',
  async (flag) => {
    const result = await new AngularAnalyzer().analyze(
      'src/foo.component.ts',
      component.replace('standalone:false', flag)
    );
    expect(result.metadata.detectedPatterns).toContainEqual({
      category: 'componentStyle',
      name: 'NgModule-based'
    });
    expect(result.metadata.detectedPatterns).not.toContainEqual({
      category: 'componentStyle',
      name: 'Standalone'
    });
    expect(result.metadata.isStandalone).toBe(false);
  }
);

it('honors standalone false on an aliased Component even with inject()', async () => {
  const result = await new AngularAnalyzer().analyze(
    'src/foo.component.ts',
    `import { Component as C, inject, ChangeDetectorRef } from '@angular/core'; @C({selector:'app-foo', standalone: false, template:''}) export class FooComponent { cdr = inject(ChangeDetectorRef); }`
  );
  expect(result.metadata.detectedPatterns).toContainEqual({
    category: 'componentStyle',
    name: 'NgModule-based'
  });
  expect(result.metadata.detectedPatterns).not.toContainEqual({
    category: 'componentStyle',
    name: 'Standalone'
  });
  expect(result.metadata).toMatchObject({
    componentType: 'component',
    isStandalone: false,
    usesInject: true
  });
});

it.each([
  [`import * as ng from '@angular/core';`, 'ng.Directive', 'directive'],
  [`import ng = require('@angular/core');`, 'ng.Pipe', 'pipe'],
  [`export import ng = require('@angular/core');`, 'ng.Component', 'component'],
  [`import { Component as C } from '@angular/core'; export { C as View };`, 'C', 'component']
])('resolves %s before classifying a decorated class', async (binding, name, kind) => {
  const analyzer = new AngularAnalyzer();
  const file = `src/foo.${kind}.ts`;
  const source = `@Other() @${name}({standalone: false}) export class Foo {}\n${binding}`;
  expect(analyzer.canAnalyze(file, source)).toBe(true);
  const result = await analyzer.analyze(file, source);
  expect(result.metadata.componentType).toBe(kind);
  expect(result.metadata.detectedPatterns).toContainEqual({
    category: 'componentStyle',
    name: 'NgModule-based'
  });
});

it('respects a literal false on an anonymous default component', async () => {
  const result = await new AngularAnalyzer().analyze(
    'src/card.component.ts',
    `import { Component, inject } from '@angular/core';
@Component({standalone: false as const}) export default class { value = inject(Token); }`
  );
  expect(result.metadata.isStandalone).toBe(false);
  expect(result.metadata.detectedPatterns).toContainEqual({
    category: 'componentStyle',
    name: 'NgModule-based'
  });
});

it('gives an explicit false precedence across decorated classes', async () => {
  const result = await new AngularAnalyzer().analyze(
    'src/foo.component.ts',
    `import { Component } from '@angular/core';
@Component({standalone: true}) class First {}
@Component({standalone: false}) export class Second {}`
  );
  expect(result.metadata.isStandalone).toBe(false);
  expect(result.components.map((item) => item.metadata.isStandalone)).toEqual([true, false]);
});

it('does not use a re-export as a local decorator binding', async () => {
  const result = await new AngularAnalyzer().analyze(
    'src/foo.component.ts',
    `export { Component } from '@angular/core';
import { Component } from './other';
@Component({standalone: true}) export class Foo {}`
  );
  expect(result.metadata.detectedPatterns).not.toContainEqual({
    category: 'componentStyle',
    name: 'Standalone'
  });
});

it('reads the standalone flag from the decorator even with a conflicting comment', async () => {
  const result = await new AngularAnalyzer().analyze(
    'src/card.component.ts',
    `import { Component } from '@angular/core';
// previously standalone: false
@Component({standalone:true, template:''})
export class CardComponent {}`
  );
  expect(result.metadata.detectedPatterns).toEqual([
    { category: 'componentStyle', name: 'Standalone' }
  ]);
  expect(result.metadata.isStandalone).toBe(true);
});

it.each([
  ['foo.component.ts', component],
  [
    'ledger.service.ts',
    `import { Injectable, signal, computed } from '@angular/core';

@Injectable({ providedIn: 'root' })
export class LedgerService {
  readonly balance = signal(0);
  readonly doubleBalance = computed(() => this.balance() * 2);
}
`
  ]
])('includes signal state from %s in team patterns', async (file, source) => {
  const result = await new AngularAnalyzer().analyze(`src/${file}`, source);
  expect(result.metadata.statePattern).toBe('signals');
  expect(result.metadata.usesSignals).toBe(true);
  expect(result.metadata.detectedPatterns).toContainEqual({
    category: 'stateManagement',
    name: 'Signals'
  });
});

it('does not count a signal import and a commented example as signal state', async () => {
  const result = await new AngularAnalyzer().analyze(
    'src/card.component.ts',
    `import { Component, signal } from '@angular/core';
// count = signal(0);
@Component({ template: '' })
export class CardComponent {}`
  );
  expect(result.metadata.detectedPatterns).not.toContainEqual({
    category: 'stateManagement',
    name: 'Signals'
  });
});
