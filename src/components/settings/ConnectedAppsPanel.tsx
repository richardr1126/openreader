'use client';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuthSession } from '@/hooks/useAuthSession';
import { requestJson } from '@/lib/client/api/http';
import { AppAvatar } from '@/components/auth/AppAvatar';
import { CheckIcon } from '@/components/icons/Icons';
import { Badge, Button, SegmentedControl } from '@/components/ui';
import { useConfig } from '@/contexts/ConfigContext';
import type { ReaderSharingDefault } from '@/lib/shared/reader-sharing';
import toast from 'react-hot-toast';
import { API_SCOPE_LABELS } from '@/lib/shared/api-scopes';

const SHARING_OPTIONS: Array<{ value: ReaderSharingDefault; label: string }> = [
  { value: 'ask', label: 'Ask' }, { value: 'share', label: 'Share' }, { value: 'private', label: 'Private' },
];
const READER_SCOPES = ['reader:read', 'reader:control'];

/** The default for books the user has not set one by one with the reader's eye switch. */
function ReaderSharingDefaultRow() {
  const { readerSharing, updateConfigKey } = useConfig();
  return <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-line-soft p-3">
    <div className="min-w-0">
      <div className="text-sm font-medium">Share books with apps</div>
      <p className="text-xs text-soft">Each book&apos;s eye switch in the reader overrides this.</p>
    </div>
    <SegmentedControl ariaLabel="Share books with apps" value={readerSharing} options={SHARING_OPTIONS} className="grid-cols-3"
      onChange={value => { void updateConfigKey('readerSharing', value).catch(() => toast.error('Could not save sharing')); }} />
  </div>;
}

type App = { id: string; name: string; verifiedDomain: string | null; logoUrl: string | null; redirectDestinations: string[]; scopes: string[]; createdAt: number };
export function ConnectedAppsPanel() {
  const { data: session } = useAuthSession();
  const client = useQueryClient();
  const key = ['connected-apps', session?.user.id];
  const query = useQuery({ queryKey: key, enabled: !!session?.user && !session.user.isAnonymous,
    queryFn: ({ signal }) => requestJson<{ data: App[] }>('/api/user/connected-apps', { signal }, 'Unable to load connected apps') });
  const disconnect = useMutation({ mutationFn: (id: string) => requestJson(`/api/user/connected-apps/${encodeURIComponent(id)}`, { method: 'DELETE' }, 'Unable to disconnect app'),
    onSuccess: () => client.invalidateQueries({ queryKey: key }) });
  if (!session?.user || session.user.isAnonymous) return null;
  return <section aria-labelledby="connected-apps-heading" className="rounded-lg border border-line bg-background p-4 sm:p-5">
    <h3 id="connected-apps-heading" className="text-sm font-semibold">Connected apps</h3>
    <p className="mt-1 text-xs text-soft">Apps you approved share your compute limits. Disconnecting stops their access immediately.</p>
    {query.data?.data.some(app => app.scopes.some(scope => READER_SCOPES.includes(scope))) && <ReaderSharingDefaultRow />}
    {query.isPending ? <p role="status" className="mt-4 text-sm text-soft">Loading connected apps…</p>
      : query.isError ? <p role="alert" className="mt-4 text-sm text-danger">Unable to load connected apps.</p>
        : !query.data?.data.length ? <p className="mt-4 text-sm text-soft">No connected apps.</p>
          : <ul className="mt-4 divide-y divide-line">{query.data.data.map(app => {
            const elsewhere = app.redirectDestinations.filter(destination => destination !== `https://${app.verifiedDomain}`);
            return <li key={app.id} className="flex items-start gap-3 py-4 first:pt-0 last:pb-0">
              <AppAvatar name={app.name} logoUrl={app.logoUrl} />
              <div className="min-w-0 flex-1">
                <div className="flex items-start justify-between gap-3">
                  <h4 className="min-w-0 text-sm font-semibold">{app.name}</h4>
                  <Button variant="secondary" size="sm" className="shrink-0" disabled={disconnect.isPending} onClick={() => disconnect.mutate(app.id)}>Disconnect</Button>
                </div>
                <div className="mt-1 space-y-1 text-xs text-soft">
                  {app.verifiedDomain
                    ? <>
                      <div className="flex items-center gap-1 text-foreground"><CheckIcon className="h-3.5 w-3.5 shrink-0 text-accent" /><span className="min-w-0 wrap-break-word">Verified as {app.verifiedDomain}</span></div>
                      <div className="break-all">{app.id}</div>
                    </>
                    : <Badge tone="foreground">Unverified app</Badge>}
                  {elsewhere.length > 0 && <div className="wrap-break-word">Returns to <span className="font-medium text-foreground">{elsewhere.join(', ')}</span></div>}
                </div>
                <ul className="mt-3 space-y-1 text-xs text-soft">{app.scopes.map(scope => <li key={scope}>{API_SCOPE_LABELS[scope] || scope}</li>)}</ul>
              </div>
            </li>;
          })}</ul>}
    {disconnect.isError && <p role="alert" className="mt-3 text-sm text-danger">Unable to disconnect app. Try again.</p>}
  </section>;
}
