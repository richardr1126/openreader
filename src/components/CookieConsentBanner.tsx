'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { getConsentState, setConsentState } from '@/lib/client/analytics';
import { EXTENSION_RETURN_PATH } from '@/lib/shared/extension-consent';
import { Transition } from '@headlessui/react';
import { Button } from '@/components/ui';

export function CookieConsentBanner() {
  return usePathname() === EXTENSION_RETURN_PATH ? null : <ConsentBanner />;
}

function ConsentBanner() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    const consent = getConsentState();
    if (consent === 'undecided') {
      // Small delay to prevent layout thrashing on load
      const timer = setTimeout(() => setShow(true), 1000);
      return () => clearTimeout(timer);
    }
  }, []);

  const handleAccept = () => {
    setConsentState('accepted');
    setShow(false);
  };

  const handleDecline = () => {
    setConsentState('declined');
    setShow(false);
  };

  if (!show) return null;

  return (
    <Transition
      as="div"
      show={show}
      enter="transition ease-standard duration-slow transform"
      enterFrom="translate-y-full opacity-0"
      enterTo="translate-y-0 opacity-100"
      leave="transition ease-standard duration-base transform"
      leaveFrom="translate-y-0 opacity-100"
      leaveTo="translate-y-full opacity-0"
      className="fixed bottom-0 left-0 right-0 z-60 px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:px-6 md:pt-6 md:pb-[max(1.5rem,env(safe-area-inset-bottom))]"
    >
      <div className="mx-auto max-w-5xl rounded-lg border border-line bg-surface p-5 shadow-elev-3 md:flex md:items-center md:justify-between md:gap-8">
        <div className="mb-4 md:mb-0">
          <h3 className="mb-2 text-lg font-bold">
            🍪 Cookies and analytics
          </h3>
          <p className="text-sm leading-relaxed text-soft">
            We use necessary cookies for sessions and anonymous abuse prevention. Optional Vercel Web Analytics is
            cookieless and loads only when you consent; your choice is saved in local storage.{' '}
            See our <Link href="/privacy" className="font-medium text-accent hover:underline">Privacy Policy</Link> for details.
          </p>
        </div>

        <div className="flex flex-col gap-3 min-w-fit sm:flex-row">
          <Button
            onClick={handleDecline}
            variant="ghost"
            size="md"
            className="whitespace-nowrap"
          >
            Decline Non-Essential
          </Button>
          <Button
            onClick={handleAccept}
            variant="primary"
            size="md"
            className="whitespace-nowrap font-bold shadow-elev-1"
          >
            Accept Analytics
          </Button>
        </div>
      </div>
    </Transition>
  );
}
