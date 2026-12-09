import { describe, it, expect } from 'vitest';
import { PatternDetector } from '../src/utils/usage-tracker.js';

describe('PatternDetector testing categories', () => {
  it('tracks e2e without polluting testingFramework', () => {
    const detector = new PatternDetector();

    detector.detectFromCode(
      "import { test } from '@playwright/test'; test('smoke', async ({ page }) => { await page.goto('/'); });",
      'apps/app/e2e/session/session.spec.ts'
    );

    const patterns = detector.getAllPatterns();
    expect(patterns.e2eFramework?.primary.name).toBe('Playwright');
    expect(patterns.testingFramework).toBeUndefined();
  });

  it('keeps unit testingFramework classification for unit tests', () => {
    const detector = new PatternDetector();

    detector.detectFromCode(
      "describe('AuthService', () => { TestBed.configureTestingModule({}); jest.spyOn(service, 'load'); });",
      'libs/library/src/lib/auth/auth.service.spec.ts'
    );

    const patterns = detector.getAllPatterns();
    expect(patterns.unitTestFramework?.primary.name).toBe('Jest');
    expect(patterns.testingFramework?.primary.name).toBe('Jest');
  });
});

describe('PatternDetector exemplars', () => {
  it('ranks the file that defines a pattern primitive ahead of its uses', () => {
    const detector = new PatternDetector();
    detector.track('dependencyInjection', 'Depends()', {
      file: 'docs/a_tutorial.py',
      snippet: 'def read(db=Depends(get_db)):'
    });
    detector.track('dependencyInjection', 'Depends()', { file: 'app/b_plain.py' });
    detector.track('dependencyInjection', 'Depends()', {
      file: 'lib/z_params.py',
      snippet: 'def Depends(dependency=None):',
      definition: true
    });
    detector.track('dependencyInjection', 'Depends()', {
      file: 'docs/c_tutorial.py',
      snippet: 'def read(user=Depends(get_user)):'
    });

    const primary = detector.getAllPatterns().dependencyInjection?.primary;
    expect(primary?.examples).toEqual([
      'lib/z_params.py',
      'docs/a_tutorial.py',
      'docs/c_tutorial.py'
    ]);
    expect(primary?.canonicalExample).toEqual({
      file: 'lib/z_params.py',
      snippet: 'def Depends(dependency=None):'
    });
  });

  it('does not let a definition flag without a snippet outrank grounded examples', () => {
    const detector = new PatternDetector();
    detector.track('routing', 'Router', { file: 'b.py', snippet: 'router = Router()' });
    detector.track('routing', 'Router', { file: 'a.py', definition: true });

    expect(detector.getAllPatterns().routing?.primary.examples).toEqual(['b.py', 'a.py']);
  });
});
