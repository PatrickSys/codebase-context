import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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

const barrelComponent = `import { Component } from './core'; import { inject, ChangeDetectorRef } from '@angular/core'; @Component({selector:'app-foo', standalone: false, template:''}) export class FooComponent { cdr = inject(ChangeDetectorRef); }`;
const namespaceBarrelComponent = `import * as ng from './core'; import { inject, ChangeDetectorRef } from '@angular/core'; @ng.Component({selector:'app-foo', standalone: false, template:''}) export class FooComponent { cdr = inject(ChangeDetectorRef); }`;

it.each([
  {
    label: 'a direct named re-export',
    core: "export { Component } from '@angular/core';",
    extra: '',
    source: barrelComponent,
    isAngularComponent: true
  },
  {
    label: 'a namespace import of a named re-export',
    core: "export { Component } from '@angular/core';",
    extra: '',
    source: namespaceBarrelComponent,
    isAngularComponent: true
  },
  {
    label: 'a namespace import with a local Component export',
    core: "export * from '@angular/core'; export const Component = () => () => {};",
    extra: '',
    source: namespaceBarrelComponent,
    isAngularComponent: false
  },
  {
    label: 'an aliased import and re-export through a star barrel',
    core: "export * from './extra';",
    extra: "import { Component as C } from '@angular/core'; export { C as Component };",
    source: `import { Component as C } from './core'; @C({selector:'app-foo', standalone: false, template:''}) export class FooComponent {}`,
    isAngularComponent: true
  },
  {
    label: 'an exported const bound to an imported alias',
    core: "import { Component as C } from '@angular/core'; export const Component = C;",
    extra: '',
    source: barrelComponent,
    isAngularComponent: true
  },
  {
    label: 'a chain of const aliases before a namespace re-export',
    core: "import * as ng from '@angular/core'; const C = ng.Component; export const Component = C;",
    extra: '',
    source: namespaceBarrelComponent,
    isAngularComponent: true
  },
  {
    label: 'a cyclic const alias',
    core: 'const C = Component; export const Component = C;',
    extra: '',
    source: barrelComponent,
    isAngularComponent: false
  },
  {
    label: 'a local export overriding a star',
    core: "export * from '@angular/core'; export const Component = () => () => {};",
    extra: '',
    source: barrelComponent,
    isAngularComponent: false
  },
  {
    label: 'conflicting star exports',
    core: "export * from '@angular/core'; export * from './extra';",
    extra: 'export const Component = () => () => {};',
    source: barrelComponent,
    isAngularComponent: false
  },
  {
    label: 'a type-only re-export',
    core: "export type { Component } from '@angular/core';",
    extra: '',
    source: barrelComponent,
    isAngularComponent: false
  }
])('resolves a Component imported through $label', async (fixture) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cbc-angular-barrel-'));
  try {
    await mkdir(path.join(root, 'src'));
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@angular/core': '^19.0.0' } })
    );
    await writeFile(path.join(root, 'src', 'core.ts'), fixture.core);
    await writeFile(path.join(root, 'src', 'extra.ts'), fixture.extra);
    const file = path.join(root, 'src', 'foo.component.ts');
    await writeFile(file, fixture.source);
    const analyzer = new AngularAnalyzer();
    expect.soft(analyzer.canAnalyze(file, fixture.source)).toBe(true);
    const result = await analyzer.analyze(file, fixture.source);
    expect(result.metadata).toMatchObject({
      componentType: fixture.isAngularComponent ? 'component' : undefined,
      isStandalone: !fixture.isAngularComponent,
      usesInject: fixture.source === barrelComponent || fixture.source === namespaceBarrelComponent
    });
    expect(result.metadata.detectedPatterns).toContainEqual({
      category: 'componentStyle',
      name: fixture.isAngularComponent ? 'NgModule-based' : 'Standalone'
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
  expect(result.metadata.statePattern).toBeUndefined();
  expect(result.metadata.usesSignals).toBe(false);
  expect(result.metadata.detectedPatterns).not.toContainEqual({
    category: 'stateManagement',
    name: 'Signals'
  });
});

it.each([
  'function run(signal: () => void) { signal(); }',
  'function run() { signal(); function signal() {} }',
  'function run() { if (ready) { var signal = callback; } signal(); }',
  'const run = ({ signal = callback }) => signal();',
  'try { run(); } catch (signal) { signal(); }',
  'for (const signal of callbacks) { signal(); }',
  'class Jobs { run(input: () => void) { input(); } }',
  'const example = "signal(1)";'
])('ignores a signal lookalike in %s', async (body) => {
  const result = await new AngularAnalyzer().analyze(
    'src/jobs.service.ts',
    `import { signal, input } from '@angular/core'; ${body}`
  );
  expect(result.metadata.usesSignals).toBe(false);
  expect(result.metadata.statePattern).toBeUndefined();
  expect(result.metadata.detectedPatterns).toEqual([]);
});

it.each([
  `import * as ng from '@angular/core'; function run(ng) { ng.signal(0); }`,
  `import type { signal } from '@angular/core'; signal(0);`,
  `export { signal } from '@angular/core'; function signal() {} signal();`,
  `import { signal as notify } from '@angular/core'; export { notify as signal }; function run() { const notify = callback; notify(); }`
])('requires a value binding at the Angular call site in %s', async (source) => {
  const result = await new AngularAnalyzer().analyze('src/jobs.service.ts', source);
  expect(result.metadata.usesSignals).toBe(false);
  expect(result.metadata.statePattern).toBeUndefined();
});

it.each([
  `import { signal as notify } from '@angular/core'; export { notify }; function run(notify) { notify(); } const count = notify(0);`,
  `import * as ng from '@angular/core'; const count = ng.signal(0);`,
  `import ng = require('@angular/core'); const count = ng.linkedSignal(() => 0);`,
  `import { linkedSignal as link } from '@angular/core'; const count = link(() => 0);`,
  `import { signal } from '@angular/core'; function run(x = signal(0)) { var signal = callback; }`
])('retains the visible Angular factory in %s', async (source) => {
  const result = await new AngularAnalyzer().analyze('src/jobs.service.ts', source);
  expect(result.metadata.statePattern).toBe('signals');
  expect(result.metadata.usesSignals).toBe(true);
  expect(result.metadata.detectedPatterns).toContainEqual({
    category: 'stateManagement',
    name: 'Signals'
  });
});

it('resolves aliased Angular input and injection calls without counting shadowed calls', async () => {
  const result = await new AngularAnalyzer().analyze(
    'src/card.component.ts',
    `import { Component, input as field, inject as get, computed, effect } from '@angular/core';
@Component({standalone: false}) export class Card {
  value = field.required<string>();
  service = get(Service);
  run(computed, effect) { computed(); effect(); }
}`
  );
  expect(result.metadata).toMatchObject({
    usesSignals: true,
    usesInject: true,
    usesComputed: false,
    usesEffect: false,
    isStandalone: false
  });
  expect(result.components[0].metadata.inputs).toEqual(['value']);
});

it.each([
  [
    'a const alias in a field initializer',
    "import { Injectable, Injector, inject as angularInject } from '@angular/core'; const inject = angularInject; @Injectable() export class Jobs { injector = inject(Injector); }",
    true
  ],
  [
    'a chain of local and namespace aliases',
    "import * as ng from '@angular/core'; const core = ng; function run() { const get = core.inject; const inject = get; return inject(ng.Injector); }",
    true
  ],
  [
    'a const destructuring binding in a field initializer',
    "import * as ng from '@angular/core'; const { inject } = ng; @ng.Injectable() export class Jobs { injector = inject(ng.Injector); }",
    true
  ],
  [
    'a renamed const destructuring binding',
    "import * as ng from '@angular/core'; const { ['inject']: get } = ng; export class Jobs { injector = get(ng.Injector); }",
    true
  ],
  [
    'a destructuring initializer with a shadowed namespace',
    "import * as ng from '@angular/core'; function run(ng) { const { inject } = ng; return inject(); }",
    false
  ],
  [
    'an alias shadowed at the call site',
    "import { inject as angularInject } from '@angular/core'; const inject = angularInject; export class Jobs { run(inject: () => void) { inject(); } }",
    false
  ],
  [
    'an import shadowed at the alias initializer',
    "import { inject as angularInject } from '@angular/core'; function run(angularInject: () => void) { const inject = angularInject; inject(); }",
    false
  ],
  [
    'a mutable alias',
    "import { inject as angularInject } from '@angular/core'; let inject = angularInject; inject = callback; inject();",
    false
  ],
  [
    'a cyclic alias',
    "import { Injectable } from '@angular/core'; const inject = get; const get = inject; @Injectable() export class Jobs { injector = inject(Injector); }",
    false
  ]
])('checks Angular injection through %s', async (_label, source, usesInject) => {
  const result = await new AngularAnalyzer().analyze('src/jobs.service.ts', source);
  expect.soft(result.metadata.usesInject).toBe(usesInject);
  const patterns = expect(result.metadata.detectedPatterns);
  (usesInject ? patterns : patterns.not).toContainEqual({
    category: 'dependencyInjection',
    name: 'inject() function'
  });
});

it('reads the bound factory and explicit flag through TypeScript assertions', async () => {
  const result = await new AngularAnalyzer().analyze(
    'src/card.component.ts',
    `import { Component, signal as create, inject } from '@angular/core';
@Component({standalone: false} as const)
export class Card { value = (create as typeof create)(0); service = inject(Service); }`
  );
  expect(result.metadata).toMatchObject({ usesSignals: true, isStandalone: false });
});
