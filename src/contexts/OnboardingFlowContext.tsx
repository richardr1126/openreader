'use client';

import { useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ClaimDataModal from '@/components/auth/ClaimDataModal';
import { GuestRetentionModal } from '@/components/auth/GuestRetentionModal';
import { PrivacyModal } from '@/components/PrivacyModal';
import { ChangelogModal } from '@/components/settings/ChangelogModal';
import { useLocalVoices } from '@/components/admin/useLocalVoices';
import { VoicesSetupModal } from '@/components/admin/VoicesSetupModal';
import { SetupCheckModal } from '@/components/admin/SetupCheckModal';
import { useSystemCheck } from '@/components/admin/useSystemCheck';
import { useSharedProviders } from '@/hooks/useSharedProviders';
import { useAuthSession } from '@/hooks/useAuthSession';
import { useRuntimeConfig } from '@/contexts/RuntimeConfigContext';
import { postChangelogVersionCheck } from '@/lib/client/api/user-state';
import { scheduleChangelogCheck } from '@/lib/client/changelog-check';
import {
  createCoalescedAsyncRunner,
  isGuestRetentionNoticeDue,
  isPrivacyAcceptedForPolicy,
  resolveNextOnboardingStep,
} from '@/lib/client/onboarding-flow';
import { PRIVACY_POLICY_UPDATED_AT_MS } from '@/lib/shared/privacy-policy';
import { useOnboardingState } from '@/hooks/useOnboardingState';
import { EMPTY_CLAIM_COUNTS, useClaimData } from '@/hooks/useClaimData';
import type { ClaimableCounts } from '@/types/client';
import { isLocalTtsProviderType } from '@openreader/tts/provider-catalog';

type BlockingModal = 'privacy' | 'claim' | 'guestRetention' | 'voices' | 'setup';

type OnboardingFlowContextValue = {
  openChangelog: () => void;
};

const OnboardingFlowContext = createContext<OnboardingFlowContextValue | null>(null);

export function OnboardingFlowProvider({ children }: { children: ReactNode }) {
  const { data: session, isPending: isSessionPending } = useAuthSession();
  const runtimeConfig = useRuntimeConfig();
  const { installProfile } = runtimeConfig;
  const router = useRouter();
  const user = session?.user as { id?: string; isAnonymous?: boolean; isAdmin?: boolean } | undefined;
  const userId = user?.id ?? null;
  const isAnonymous = Boolean(user?.isAnonymous);
  const { query: claimCountsQuery } = useClaimData(Boolean(userId && !isAnonymous));
  const refetchClaimCounts = claimCountsQuery.refetch;

  const { query: onboardingQuery, mutation: onboardingMutation } = useOnboardingState();
  const saveOnboarding = onboardingMutation.mutate;

  // Desktop has no usable voice until Kokoro is downloaded or a voice service
  // is added. Derived from that state alone, so the step returns on the next
  // launch while it is still true (an interrupted download, say).
  const offerVoices = installProfile === 'desktop' && Boolean(user?.isAdmin);
  const voices = useLocalVoices({ enabled: offerVoices });
  const { providers: sharedProviders, isLoading: sharedProvidersLoading } = useSharedProviders();
  const voicesLoading = offerVoices && (voices.isPending || sharedProvidersLoading);
  const voicesNeeded = offerVoices && Boolean(voices.status) && !voices.error
    && !voices.installed && !voices.downloading && !voices.status?.downloading
    && !sharedProviders.some((provider) => !provider.retired && !isLocalTtsProviderType(provider.providerType));
  const voicesHandledRef = useRef(false);

  // Admins get the system check once per app version, including the first
  // administrator right after activation. It only interrupts when something
  // needs fixing.
  const { appVersion } = runtimeConfig;
  const setupCheckDue = Boolean(user?.isAdmin) && onboardingQuery.data !== undefined
    && onboardingQuery.data.setupCheckSeenVersion !== appVersion;
  const setupCheck = useSystemCheck({ enabled: setupCheckDue });
  const setupProblems = useMemo(
    () => setupCheck.data?.filter((item) => item.status !== 'ok') ?? [],
    [setupCheck.data],
  );
  const setupCheckLoading = setupCheckDue && !setupCheck.data && !setupCheck.error;
  // A clean or dismissed check is recorded as seen. This mount remembers it per
  // admin and version even if that save fails, so the dialog never returns and
  // the save is not resent; the stored version then makes it run again on the
  // next load. A failed check records nothing and also runs again next load.
  const setupCheckKey = `${userId}:${appVersion}`;
  const [setupCheckDismissedKey, setSetupCheckDismissedKey] = useState<string | null>(null);
  const setupCheckPending = setupCheckDue && setupCheckDismissedKey !== setupCheckKey && setupProblems.length > 0;
  const setupCheckAutoSavedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!setupCheckDue || !setupCheck.data || setupProblems.length > 0) return;
    if (setupCheckAutoSavedRef.current === setupCheckKey) return;
    setupCheckAutoSavedRef.current = setupCheckKey;
    saveOnboarding({ setupCheckSeenVersion: appVersion });
  }, [appVersion, saveOnboarding, setupCheck.data, setupCheckDue, setupCheckKey, setupProblems.length]);
  const guestRetentionDays = onboardingQuery.data?.guestRetentionDays ?? null;
  const guestRetentionHandledRef = useRef(false);
  const [activeBlockingModal, setActiveBlockingModal] = useState<BlockingModal | null>(null);
  const [claimModalOwnerId, setClaimModalOwnerId] = useState<string | null>(null);
  const [claimableCounts, setClaimableCounts] = useState<ClaimableCounts>(EMPTY_CLAIM_COUNTS);
  const [isChangelogOpen, setIsChangelogOpen] = useState(false);

  const pendingChangelogOpenRef = useRef(false);
  const claimDismissedUsersRef = useRef<Set<string>>(new Set());
  const changelogVersionCheckKeyRef = useRef<string | null>(null);
  const changelogVersionCheckInFlightRef = useRef<string | null>(null);
  const currentUserIdRef = useRef(userId);

  const runOnceFlowRef = useRef<() => Promise<void>>(async () => {});

  const flowRunnerRef = useRef<(() => Promise<void>) | null>(null);
  const runFlow = useCallback(() => {
    flowRunnerRef.current ??= createCoalescedAsyncRunner(() => runOnceFlowRef.current());
    return flowRunnerRef.current();
  }, []);

  const runOnceFlow = useCallback(async () => {
    // Wait until the onboarding state has actually loaded before deciding whether
    // to show the privacy modal. Otherwise the not-yet-loaded query (data === undefined)
    // reads as "not accepted", the modal flashes on first paint, then closes once the
    // real state arrives.
    const onboardingData = onboardingQuery.data;
    if (onboardingData === undefined) {
      return;
    }

    // The privacy notice describes a hosted instance and its operator. On desktop
    // the person using the app is its only owner and nothing leaves the machine.
    const privacyRequired = installProfile === 'server';
    const privacyAccepted = !privacyRequired || isPrivacyAcceptedForPolicy(
      onboardingData.privacyAcceptedAtMs,
      PRIVACY_POLICY_UPDATED_AT_MS,
    );

    const isClaimEligible = Boolean(
      userId
      && !isAnonymous
      && !claimDismissedUsersRef.current.has(userId),
    );

    let claimCounts = EMPTY_CLAIM_COUNTS;
    let claimHasData = false;

    if (isClaimEligible) {
      const claimResult = await refetchClaimCounts();
      if (
        currentUserIdRef.current !== userId
        || (userId !== null && claimDismissedUsersRef.current.has(userId))
      ) {
        return;
      }
      if (claimResult.isError) {
        console.error('Failed to check claimable data:', claimResult.error);
        return;
      }
      claimCounts = claimResult.data ?? EMPTY_CLAIM_COUNTS;
      const total = claimCounts.documents
        + claimCounts.preferences
        + claimCounts.progress
        + claimCounts.documentSettings
        + claimCounts.folders
        + claimCounts.onboarding;
      claimHasData = total > 0;
      if (!claimHasData && userId) {
        claimDismissedUsersRef.current.add(userId);
      }
    }

    // Decide the voices and setup steps only once their inputs have loaded, so
    // they never open over the changelog.
    if (voicesLoading || setupCheckLoading) return;

    const nextStep = resolveNextOnboardingStep({
      privacyRequired,
      privacyAccepted,
      claimEligible: isClaimEligible,
      claimHasData,
      guestRetentionPending: !guestRetentionHandledRef.current
        && isGuestRetentionNoticeDue(guestRetentionDays, onboardingData.guestRetentionSeenDays),
      // Once open, the step stays until the owner chooses, even as the
      // download it started changes what voicesNeeded reads.
      voicesPending: !voicesHandledRef.current && (activeBlockingModal === 'voices' || voicesNeeded),
      setupPending: setupCheckPending,
      changelogPending: pendingChangelogOpenRef.current,
    });

    const nextBlockingModal = nextStep === 'privacy' || nextStep === 'claim' || nextStep === 'guestRetention'
      || nextStep === 'voices' || nextStep === 'setup'
      ? nextStep
      : null;
    // Close the current step first; the flow runs again once none is open.
    if (activeBlockingModal !== null && activeBlockingModal !== nextBlockingModal) {
      setActiveBlockingModal(null);
      return;
    }

    if (nextStep === 'privacy') {
      setActiveBlockingModal('privacy');
      return;
    }

    if (nextStep === 'claim') {
      setClaimableCounts(claimCounts);
      setClaimModalOwnerId(userId);
      setActiveBlockingModal('claim');
      return;
    }

    if (nextStep === 'guestRetention') {
      setActiveBlockingModal('guestRetention');
      return;
    }

    if (nextStep === 'voices') {
      setActiveBlockingModal('voices');
      return;
    }

    if (nextStep === 'setup') {
      setActiveBlockingModal('setup');
      return;
    }

    if (nextStep === 'changelog') {
      pendingChangelogOpenRef.current = false;
      setIsChangelogOpen(true);
    }
  }, [activeBlockingModal, guestRetentionDays, installProfile, isAnonymous, onboardingQuery.data, refetchClaimCounts, setupCheckLoading, setupCheckPending, userId, voicesLoading, voicesNeeded]);

  useEffect(() => {
    const previousUserId = currentUserIdRef.current;
    currentUserIdRef.current = userId;
    if (previousUserId !== userId) {
      // Choices made this session belong to the account that made them.
      guestRetentionHandledRef.current = false;
      voicesHandledRef.current = false;
    }
    if (
      previousUserId !== userId
      && activeBlockingModal === 'claim'
      && claimModalOwnerId !== userId
    ) {
      setActiveBlockingModal(null);
    }
  }, [activeBlockingModal, claimModalOwnerId, userId]);

  useEffect(() => {
    runOnceFlowRef.current = runOnceFlow;
  }, [runOnceFlow]);

  // A closed step lets the flow present the next one.
  useEffect(() => {
    if (activeBlockingModal === null) void runFlow();
  }, [activeBlockingModal, runFlow]);

  const handleClaimComplete = useCallback(() => {
    if (claimModalOwnerId) {
      claimDismissedUsersRef.current.add(claimModalOwnerId);
    }
    setActiveBlockingModal(null);
  }, [claimModalOwnerId]);

  const handleGuestRetentionSeen = useCallback((createAccount: boolean) => {
    // A failed save only means the notice returns on the next load.
    if (guestRetentionDays !== null) saveOnboarding({ guestRetentionSeenDays: guestRetentionDays });
    guestRetentionHandledRef.current = true;
    setActiveBlockingModal(null);
    if (createAccount) router.push('/signup');
  }, [guestRetentionDays, router, saveOnboarding]);

  const handleVoicesChosen = useCallback((useService: boolean) => {
    voicesHandledRef.current = true;
    setActiveBlockingModal(null);
    if (useService) router.push('/app/settings?section=providers');
  }, [router]);

  const handleSetupCheckClosed = useCallback((openMaintenance: boolean) => {
    setSetupCheckDismissedKey(setupCheckKey);
    saveOnboarding({ setupCheckSeenVersion: appVersion });
    setActiveBlockingModal(null);
    if (openMaintenance) router.push('/app/settings?section=maintenance');
  }, [appVersion, router, saveOnboarding, setupCheckKey]);

  useEffect(() => {
    void runFlow();
  }, [isAnonymous, onboardingQuery.data, runFlow, setupCheckLoading, setupCheckPending, userId, voicesLoading, voicesNeeded]);

  useEffect(() => {
    return scheduleChangelogCheck({
      isSessionPending,
      sessionUserId: userId,
      appVersion: runtimeConfig.appVersion,
      completedRef: changelogVersionCheckKeyRef,
      inFlightRef: changelogVersionCheckInFlightRef,
      postCheck: async (currentVersion) => postChangelogVersionCheck(currentVersion),
      onShouldOpen: () => {
        pendingChangelogOpenRef.current = true;
        void runFlow();
      },
      delayMs: 120,
      retryDelayMs: 400,
    });
  }, [isSessionPending, runFlow, runtimeConfig.appVersion, userId]);

  const contextValue = useMemo<OnboardingFlowContextValue>(() => ({
    openChangelog: () => setIsChangelogOpen(true),
  }), []);

  return (
    <OnboardingFlowContext.Provider value={contextValue}>
      {children}
      <PrivacyModal
        isOpen={activeBlockingModal === 'privacy'}
        onDismiss={() => { }}
      />
      <ClaimDataModal
        isOpen={activeBlockingModal === 'claim' && claimModalOwnerId === userId}
        claimableCounts={claimableCounts}
        onDismiss={handleClaimComplete}
        onClaimed={handleClaimComplete}
      />
      {guestRetentionDays !== null ? (
        <GuestRetentionModal
          days={guestRetentionDays}
          isOpen={activeBlockingModal === 'guestRetention'}
          onContinue={() => handleGuestRetentionSeen(false)}
          onCreateAccount={() => handleGuestRetentionSeen(true)}
        />
      ) : null}
      <VoicesSetupModal
        isOpen={activeBlockingModal === 'voices'}
        voices={voices}
        onContinue={() => handleVoicesChosen(false)}
        onUseService={() => handleVoicesChosen(true)}
      />
      <SetupCheckModal
        isOpen={activeBlockingModal === 'setup'}
        problems={setupProblems}
        onClose={() => handleSetupCheckClosed(false)}
        onOpenMaintenance={() => handleSetupCheckClosed(true)}
      />
      <ChangelogModal
        open={isChangelogOpen}
        onClose={() => setIsChangelogOpen(false)}
      />
    </OnboardingFlowContext.Provider>
  );
}

export function useOnboardingFlow() {
  const context = useContext(OnboardingFlowContext);
  if (!context) {
    throw new Error('useOnboardingFlow must be used inside OnboardingFlowProvider');
  }
  return context;
}
