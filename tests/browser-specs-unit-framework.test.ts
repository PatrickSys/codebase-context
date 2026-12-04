import { expect, it } from 'vitest';
import { PatternDetector } from '../src/utils/usage-tracker.js';

it('keeps Playwright assertions out of unit-test framework adoption', () => {
  const detector = new PatternDetector();
  detector.detectFromCode(
    `import { test, expect } from '@playwright/test';
test('home', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading')).toBeVisible();
});`,
    'e2e/home.spec.ts'
  );
  detector.detectFromCode(
    `import { it, expect } from 'vitest';
it('adds', () => { expect(1 + 1).toBe(2); });`,
    'src/math.test.ts'
  );

  const patterns = detector.getAllPatterns();
  expect(patterns.e2eFramework.primary.name).toBe('Playwright');
  expect(patterns.unitTestFramework).toMatchObject({
    primary: { name: 'Vitest', count: 1, frequency: '100%' }
  });
  expect(patterns.unitTestFramework.alsoDetected).toBeUndefined();
});

it('still counts a plain unit spec without e2e markers as Generic Test', () => {
  const detector = new PatternDetector();
  detector.detectFromCode(
    `describe('math', () => {
  it('adds', () => {
    expect(1 + 1).toBe(2);
  });
});`,
    'src/math.spec.ts'
  );

  const patterns = detector.getAllPatterns();
  expect(patterns.e2eFramework).toBeUndefined();
  expect(patterns.unitTestFramework).toMatchObject({
    primary: { name: 'Generic Test', count: 1 }
  });
});

it('keeps a unit framework when the same file also has e2e markers', () => {
  const detector = new PatternDetector();
  detector.detectFromCode(
    `describe('button', () => {
  it('mounts', () => {
    TestBed.configureTestingModule({});
    cy.get('button').click();
  });
});`,
    'src/button.spec.ts'
  );

  const patterns = detector.getAllPatterns();
  expect(patterns.e2eFramework.primary.name).toBe('Cypress');
  expect(patterns.unitTestFramework).toMatchObject({
    primary: { name: 'Angular TestBed', count: 1 }
  });
});
