import { expect, it } from 'vitest';
import { PatternDetector } from '../src/utils/usage-tracker.js';

it('keeps the canonical example for a recorded alternative in generated pattern data', () => {
  const detector = new PatternDetector();
  const category = 'dependencyInjection';
  const primary = {
    file: 'src/auth/auth.service.ts',
    snippet: 'const auth = inject(AuthService);'
  };
  const alternative = {
    file: 'src/session/session.service.ts',
    snippet: 'constructor(private auth: AuthService) {}'
  };

  detector.track(category, 'inject() function', primary);
  detector.track(category, 'inject() function');
  detector.track(category, 'Constructor injection', alternative);

  const pattern = detector.getAllPatterns()[category];
  expect(pattern.primary.canonicalExample).toEqual(primary);
  expect(pattern.alsoDetected).toMatchObject([
    { name: 'Constructor injection', frequency: '33%', canonicalExample: alternative }
  ]);
});
