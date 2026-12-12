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
