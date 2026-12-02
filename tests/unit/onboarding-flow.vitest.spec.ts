import { describe, expect, test } from 'vitest';

import { createCoalescedAsyncRunner, isGuestRetentionNoticeDue, isPrivacyAcceptedForPolicy, resolveNextOnboardingStep } from '../../src/lib/client/onboarding-flow';

describe('privacy policy acceptance', () => {
  const updatedAt = 1_000;

  test('requires acceptance after the policy revision', () => {
    expect(isPrivacyAcceptedForPolicy(999, updatedAt)).toBe(false);
    expect(isPrivacyAcceptedForPolicy(updatedAt, updatedAt)).toBe(false);
    expect(isPrivacyAcceptedForPolicy(1_001, updatedAt)).toBe(true);
  });
});

describe('guest retention notice', () => {
  test('is due once and again only when the period shrinks', () => {
    expect(isGuestRetentionNoticeDue(null, null)).toBe(false);
    expect(isGuestRetentionNoticeDue(30, null)).toBe(true);
    expect(isGuestRetentionNoticeDue(30, 30)).toBe(false);
    expect(isGuestRetentionNoticeDue(90, 30)).toBe(false);
    expect(isGuestRetentionNoticeDue(14, 30)).toBe(true);
  });
});

describe('onboarding flow resolver', () => {
  test('shows the guest retention notice after privacy and before later steps', () => {
    const snapshot = {
      privacyRequired: true,
      privacyAccepted: false,
      claimEligible: false,
      claimHasData: false,
      guestRetentionPending: true,
      voicesPending: true,
      setupPending: false,
      changelogPending: true,
    };
    expect(resolveNextOnboardingStep(snapshot)).toBe('privacy');
    expect(resolveNextOnboardingStep({ ...snapshot, privacyAccepted: true })).toBe('guestRetention');
  });

  test('resolves deterministic order with privacy first', () => {
    const step = resolveNextOnboardingStep({
      privacyRequired: true,
      privacyAccepted: false,
      claimEligible: true,
      claimHasData: true,
      guestRetentionPending: false,
      voicesPending: false,
      setupPending: false,
      changelogPending: true,
    });

    expect(step).toBe('privacy');
  });

  test('resolves claim after privacy is accepted', () => {
    const step = resolveNextOnboardingStep({
      privacyRequired: true,
      privacyAccepted: true,
      claimEligible: true,
      claimHasData: true,
      guestRetentionPending: false,
      voicesPending: false,
      setupPending: false,
      changelogPending: true,
    });

    expect(step).toBe('claim');
  });

  test('resolves voices after claim and before the changelog', () => {
    const step = resolveNextOnboardingStep({
      privacyRequired: false,
      privacyAccepted: true,
      claimEligible: true,
      claimHasData: false,
      guestRetentionPending: false,
      voicesPending: true,
      setupPending: false,
      changelogPending: true,
    });

    expect(step).toBe('voices');
  });

  test('resolves the admin setup check after voices and before the changelog', () => {
    const snapshot = {
      privacyRequired: false,
      privacyAccepted: true,
      claimEligible: false,
      claimHasData: false,
      guestRetentionPending: false,
      voicesPending: true,
      setupPending: true,
      changelogPending: true,
    };
    expect(resolveNextOnboardingStep(snapshot)).toBe('voices');
    expect(resolveNextOnboardingStep({ ...snapshot, voicesPending: false })).toBe('setup');
    expect(resolveNextOnboardingStep({ ...snapshot, voicesPending: false, setupPending: false })).toBe('changelog');
  });

  test('resolves changelog when prior steps are clear', () => {
    const step = resolveNextOnboardingStep({
      privacyRequired: true,
      privacyAccepted: true,
      claimEligible: true,
      claimHasData: false,
      guestRetentionPending: false,
      voicesPending: false,
      setupPending: false,
      changelogPending: true,
    });

    expect(step).toBe('changelog');
  });

  test('resolves done when no steps are pending', () => {
    const authStep = resolveNextOnboardingStep({
      privacyRequired: true,
      privacyAccepted: true,
      claimEligible: true,
      claimHasData: false,
      guestRetentionPending: false,
      voicesPending: false,
      setupPending: false,
      changelogPending: false,
    });
    const minimalStep = resolveNextOnboardingStep({
      privacyRequired: false,
      privacyAccepted: false,
      claimEligible: false,
      claimHasData: false,
      guestRetentionPending: false,
      voicesPending: false,
      setupPending: false,
      changelogPending: false,
    });

    expect(authStep).toBe('done');
    expect(minimalStep).toBe('done');
  });
});

describe('coalesced onboarding runner', () => {
  test('coalesces concurrent triggers into one extra rerun', async () => {
    let runs = 0;
    let nestedRequested = false;

    const run = createCoalescedAsyncRunner(async () => {
      runs += 1;
      if (!nestedRequested) {
        nestedRequested = true;
        await run();
      }
    });

    await run();
    expect(runs).toBe(2);
  });

  test('does not rerun when no trigger arrives during execution', async () => {
    let runs = 0;
    const run = createCoalescedAsyncRunner(async () => {
      runs += 1;
    });

    await run();
    expect(runs).toBe(1);
  });
});
