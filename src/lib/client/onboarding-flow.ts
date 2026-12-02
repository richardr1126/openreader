export type OnboardingStep = 'privacy' | 'claim' | 'guestRetention' | 'voices' | 'setup' | 'changelog' | 'done';

export type OnboardingStepSnapshot = {
  privacyRequired: boolean;
  privacyAccepted: boolean;
  claimEligible: boolean;
  claimHasData: boolean;
  guestRetentionPending: boolean;
  /** Desktop with no usable voice yet: Kokoro not downloaded and no voice service. */
  voicesPending: boolean;
  /** An admin's once-per-version system check found something to fix. */
  setupPending: boolean;
  changelogPending: boolean;
};

export function isPrivacyAcceptedForPolicy(
  privacyAcceptedAtMs: number | null | undefined,
  policyUpdatedAtMs: number,
): boolean {
  return typeof privacyAcceptedAtMs === 'number'
    && Number.isFinite(privacyAcceptedAtMs)
    && privacyAcceptedAtMs > policyUpdatedAtMs;
}

export function resolveNextOnboardingStep(snapshot: OnboardingStepSnapshot): OnboardingStep {
  if (snapshot.privacyRequired && !snapshot.privacyAccepted) {
    return 'privacy';
  }

  if (snapshot.claimEligible && snapshot.claimHasData) {
    return 'claim';
  }

  if (snapshot.guestRetentionPending) {
    return 'guestRetention';
  }

  if (snapshot.voicesPending) {
    return 'voices';
  }

  if (snapshot.setupPending) {
    return 'setup';
  }

  if (snapshot.changelogPending) {
    return 'changelog';
  }

  return 'done';
}

/** Due once per guest, and again if the period gets shorter than the one they saw. */
export function isGuestRetentionNoticeDue(days: number | null, seenDays: number | null): boolean {
  return days !== null && (seenDays === null || days < seenDays);
}

export function createCoalescedAsyncRunner(runOnce: () => Promise<void>): () => Promise<void> {
  let running = false;
  let rerunRequested = false;

  return async () => {
    if (running) {
      rerunRequested = true;
      return;
    }

    running = true;
    try {
      do {
        rerunRequested = false;
        await runOnce();
      } while (rerunRequested);
    } finally {
      running = false;
    }
  };
}
