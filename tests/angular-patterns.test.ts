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
