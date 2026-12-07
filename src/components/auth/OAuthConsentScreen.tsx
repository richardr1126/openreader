'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import toast from 'react-hot-toast';
import { Badge, Button, ButtonLink, Checkbox, Field, InlineButton, Input } from '@/components/ui';
import { AuthCard } from '@/components/auth/AuthCard';
import { AppAvatar } from '@/components/auth/AppAvatar';
import { CheckIcon } from '@/components/icons/Icons';
import { LoadingSpinner } from '@/components/Spinner';
import { useAuthSession } from '@/hooks/useAuthSession';
import { useAuthConfig } from '@/contexts/AuthRateLimitContext';
import { useRuntimeConfig } from '@/contexts/RuntimeConfigContext';
import { getAuthClient } from '@/lib/client/auth-client';
import { requestJson } from '@/lib/client/api/http';
import { API_SCOPE_LABELS } from '@/lib/shared/api-scopes';
import { EXTENSION_READER_OPT_IN } from '@/lib/shared/extension-consent';
import { DESKTOP_PROTOCOL } from '@/lib/shared/desktop-protocol';

type RequestInfo = { name: string; scopes: string[]; apis: string[]; uncheckedScopes: string[]; destination: string | null; clientId: string; logoUrl: string | null; verifiedDomain: string | null };
export function OAuthConsentScreen({ device = false }: { device?: boolean }) {
  const search = useSearchParams();
  const query = search.toString();
  const router = useRouter();
  const { data: session, isPending } = useAuthSession();
  const { baseUrl } = useAuthConfig();
  const { installProfile } = useRuntimeConfig();
  const linkedCode = search.get('user_code')?.trim() || '';
  const linkedReaderOptIn = search.get(EXTENSION_READER_OPT_IN) === '1';
  const [code, setCode] = useState(linkedCode);
  const [checkedCode, setCheckedCode] = useState(linkedCode);
  const [attempt, setAttempt] = useState(0);
  const [info, setInfo] = useState<RequestInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Both approval routes grant only the permissions the user leaves checked.
  const [declined, setDeclined] = useState<ReadonlySet<string>>(() => new Set());
  const [decision, setDecision] = useState<'allow' | 'deny' | null>(null);
  const [finished, setFinished] = useState<{ title: string; detail: string } | null>(null);
  const accountReady = !!session?.user && !session.user.isAnonymous;
  const busy = decision !== null;
  const accepted = info ? info.scopes.filter(scope => !declined.has(scope)) : [];
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function toggleScope(scope: string, allowed: boolean) {
    setDeclined(current => {
      const next = new Set(current);
      if (allowed) next.delete(scope);
      else next.add(scope);
      return next;
    });
  }

  useEffect(() => {
    if (!accountReady || (device && !checkedCode)) return;
    const controller = new AbortController();
    // The request below owns these fields while it runs.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true); setInfo(null); setError(null); setDeclined(new Set());
    const params = new URLSearchParams(device ? { user_code: checkedCode } : { query });
    if (device && linkedReaderOptIn && checkedCode === linkedCode) params.set(EXTENSION_READER_OPT_IN, '1');
    void requestJson<RequestInfo>(`/api/oauth/request?${params}`, { signal: controller.signal }, 'Unable to read this request')
      .then(next => {
        if (controller.signal.aborted) return;
        setDeclined(new Set(next.uncheckedScopes));
        setInfo(next);
      }).catch(error => { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'Unable to read this request.'); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [accountReady, device, checkedCode, attempt, query, linkedCode, linkedReaderOptIn]);

  async function decide(accept: boolean) {
    if (!info) return;
    setDecision(accept ? 'allow' : 'deny'); setError(null);
    try {
      const client = getAuthClient(baseUrl);
      if (device) {
        if (accept) {
          const params = new URLSearchParams({ scope: accepted.join(' ') });
          await requestJson(`/api/auth/device/approve?${params}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userCode: checkedCode }),
          }, 'Unable to approve this request');
          if (installProfile === 'desktop') {
            // Let approval finish even if the owner navigates away, but don't hijack their new page.
            if (mounted.current) {
              toast.success('Access approved. Return to the app you’re connecting.');
              router.replace('/app/settings?section=connected-apps');
            }
            return;
          }
        } else {
          const result = await client.device.deny({ userCode: checkedCode });
          if (result.error) throw new Error(result.error.error_description || 'Unable to deny this request.');
        }
        setFinished(accept
          ? { title: 'Device connected', detail: 'Device approved. Return to your device to finish connecting.' }
          : { title: 'Request denied', detail: 'You can close this page.' });
      } else {
        const result = await client.oauth2.consent({ accept, scope: accepted.join(' ') });
        if (result.error) throw new Error(result.error.message || 'Unable to complete this request.');
        // The auth client's redirect hook follows the provider-validated destination, and the
        // page can stay open after an app link, so the buttons stay disabled.
        return;
      }
      setDecision(null);
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Unable to complete this request.');
      setDecision(null);
    }
  }

  function clearCode() {
    setInfo(null); setError(null); setCode(''); setCheckedCode('');
  }

  const deviceParams = new URLSearchParams({ user_code: code });
  if (linkedReaderOptIn && code === linkedCode) deviceParams.set(EXTENSION_READER_OPT_IN, '1');
  const signIn = device ? `/signin?returnTo=${encodeURIComponent(`/oauth/device?${deviceParams}`)}` : `/signin?${query}`;
  // Desktop signs its owner in only inside the app window (desktop/src/handoff.mjs).
  const continueIn = device && installProfile === 'desktop' ? `${DESKTOP_PROTOCOL}://oauth/device?${deviceParams}` : null;

  async function switchAccount() {
    setError(null);
    const { error } = await getAuthClient(baseUrl).signOut();
    if (error) setError(error.message || 'Unable to sign out.');
    else router.push(signIn);
  }

  const failed = !device && !info && !loading && !!error;
  const title = !isPending && !accountReady ? 'Sign in to connect'
    : finished ? finished.title
    : info ? `${info.name} wants to connect`
    : failed ? 'This request can’t continue'
    : device ? 'Connect a device' : 'Connect an app';
  const warning = !info ? null
    : device ? 'Only allow a code shown by a device you are using, never one someone sent you.'
    : info.verifiedDomain ? null
    : 'OpenReader can’t confirm who made this app. Allow it only if you just started connecting it.';
  const returnsElsewhere = info?.destination && info.destination !== `https://${info.verifiedDomain}`;

  return <AuthCard title={title} description={info && !finished && <div className="flex items-start gap-3">
    <AppAvatar name={info.name} logoUrl={info.logoUrl} />
    <div className="min-w-0 space-y-1">
      {info.verifiedDomain
        ? <>
          <div className="flex items-center gap-1 text-foreground"><CheckIcon className="h-4 w-4 shrink-0 text-accent" /><span className="min-w-0 wrap-break-word">Verified as {info.verifiedDomain}</span></div>
          <div className="break-all text-xs">{info.clientId}</div>
        </>
        : <Badge tone="foreground">Unverified app</Badge>}
      {returnsElsewhere && <div>Returns to <span className="wrap-break-word font-medium text-foreground">{info.destination}</span></div>}
    </div>
  </div>}>
        {isPending ? <LoadingSpinner className="mx-auto h-6 w-6 text-soft" /> : !accountReady ? <>
          {continueIn ? <ButtonLink href={continueIn} variant="primary" className="w-full">Open OpenReader Desktop</ButtonLink> : <>
            <p className="text-sm text-soft">Guest sessions can’t approve access.</p>
            <ButtonLink href={signIn} variant="primary" className="w-full">Sign in</ButtonLink>
          </>}
        </> : finished ? <p role="status" className="text-sm text-soft">{finished.detail}</p> : <>
          {device && !info && <form className="flex items-end gap-2" onSubmit={event => { event.preventDefault(); setCheckedCode(code.trim()); setAttempt(count => count + 1); }}>
            <Field label="Code shown on your device" className="flex-1"><Input aria-label="Code shown on your device" className="font-mono" value={code} onChange={event => setCode(event.target.value)} autoComplete="off" autoFocus={!linkedCode} maxLength={64} disabled={loading} /></Field>
            <Button type="submit" variant="primary" disabled={loading || !code.trim()}>Check code</Button>
          </form>}
          {loading && <div role="status" aria-label="Reading connection request" className="flex justify-center py-2"><LoadingSpinner className="h-6 w-6 text-soft" /></div>}
          {info && <>
            {device && <div className="flex items-center justify-between gap-3 rounded-md border border-line bg-surface-sunken px-3 py-2 text-sm">
              <span className="min-w-0"><span className="text-soft">Code </span><span className="wrap-break-word font-mono font-medium text-foreground">{checkedCode}</span></span>
              <InlineButton className="shrink-0 whitespace-nowrap" disabled={busy} onClick={clearCode}>Use a different code</InlineButton>
            </div>}
            {warning && <p className="text-sm text-soft">{warning}</p>}
            <div>
              <h2 className="mb-2 text-sm font-semibold text-foreground">{info.apis.length > 1 ? 'Through these APIs' : 'Through this API'}</h2>
              <ul className="space-y-2">
                {info.apis.map(api => <li key={api} className="flex gap-2 text-sm text-foreground"><CheckIcon className="mt-0.5 h-4 w-4 shrink-0 text-soft" /><span>{api}</span></li>)}
              </ul>
            </div>
            <div>
              <h2 className="mb-2 text-sm font-semibold text-foreground">Allow this app to</h2>
              <ul className="space-y-2">
                {info.scopes.map(scope => <li key={scope} className="text-sm text-foreground">
                  <label className="flex cursor-pointer gap-2">
                    <Checkbox className="mt-0.5 shrink-0" checked={!declined.has(scope)} disabled={busy} onChange={event => toggleScope(scope, event.target.checked)} />
                    <span>{API_SCOPE_LABELS[scope] || scope}</span>
                  </label>
                </li>)}
              </ul>
            </div>
            <p className="text-xs leading-relaxed text-soft">It can’t see your provider keys or administer this instance. Disconnect it anytime in Settings → Connected apps.</p>
            {installProfile !== 'desktop' && session?.user && <div className="flex items-center justify-between gap-3 border-t border-line pt-4 text-sm">
              <span className="min-w-0 text-soft">Signed in as <span className="wrap-break-word font-medium text-foreground">{session.user.name || session.user.email}</span>
                {session.user.name && session.user.email && <span className="block break-all text-xs">{session.user.email}</span>}</span>
              <InlineButton className="shrink-0 whitespace-nowrap" disabled={busy} onClick={() => void switchAccount()}>Switch account</InlineButton>
            </div>}
            <div className="grid grid-cols-2 gap-2">
              <Button variant="secondary" disabled={busy} onClick={() => void decide(false)}>Deny</Button>
              <Button variant="primary" disabled={busy || accepted.length === 0} onClick={() => void decide(true)}>{decision === 'allow' ? 'Connecting…' : 'Allow access'}</Button>
            </div>
          </>}
        </>}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </AuthCard>;
}
