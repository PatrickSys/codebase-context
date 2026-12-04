import path from 'node:path';
import { expect, it } from 'vitest';
import { AngularAnalyzer } from '../src/analyzers/angular/index';

it('keeps the path-based Angular layer when analyzing a Windows source path', async () => {
  const source = `import { Injectable } from '@angular/core';

@Injectable({ providedIn: 'root' })
export class FormatterService {}`;
  const file = path.win32.join('C:/project/src', 'shared', 'formatter.service.ts');

  const result = await new AngularAnalyzer().analyze(file, source);

  expect(result.chunks[0]?.layer).toBe('shared');
});
