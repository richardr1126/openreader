import { expect, test } from 'vitest';
import { createFragmentRenderBudget } from '../../src/api/playback/fragment-render-budget';

test('fragment rendering has two permits and release cannot add capacity twice', () => {
  const budget = createFragmentRenderBudget();
  const releaseFirst = budget.tryAcquire();
  const releaseSecond = budget.tryAcquire();
  expect(releaseFirst).toBeTypeOf('function');
  expect(releaseSecond).toBeTypeOf('function');
  expect(budget.tryAcquire()).toBeUndefined();
  releaseFirst!();
  releaseFirst!();
  const releaseReplacement = budget.tryAcquire();
  expect(releaseReplacement).toBeTypeOf('function');
  expect(budget.tryAcquire()).toBeUndefined();
  releaseSecond!();
  releaseReplacement!();
});
