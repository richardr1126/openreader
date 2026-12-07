'use client';
import Link from 'next/link';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuthSession } from '@/hooks/useAuthSession';
import { requestJson } from '@/lib/client/api/http';
import { AppAvatar } from '@/components/auth/AppAvatar';
import { CheckIcon, ExternalLinkIcon } from '@/components/icons/Icons';
import { Badge, Button, SegmentedControl } from '@/components/ui';
import { useConfig } from '@/contexts/ConfigContext';
import { useAuthConfig } from '@/contexts/AuthRateLimitContext';
import type { ReaderSharingDefault } from '@/lib/shared/reader-sharing';
import toast from 'react-hot-toast';
import { API_SCOPE_LABELS } from '@/lib/shared/api-scopes';
import { useBrowserExtensionBeta } from '@/hooks/useBrowserExtensionBeta';

const SHARING_OPTIONS: Array<{ value: ReaderSharingDefault; label: string }> = [
  { value: 'ask', label: 'Ask' }, { value: 'share', label: 'Share' }, { value: 'private', label: 'Private' },
];
const READER_SCOPES = ['reader:read', 'reader:control'];
const MCP_DOCS_URL = 'https://docs.openreader.richardr.dev/reference/mcp#connect-a-client';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const subscribeToDesktopShell = () => () => {}; // The preload bridge is fixed for the lifetime of the window.
const hasDesktopShell = () => 'openreaderDesktop' in window;
const noDesktopShell = () => false;

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return <Button variant="secondary" size="sm" className="shrink-0" aria-label={copied ? 'Copied' : label}
    onClick={() => {
      // The Clipboard API needs a secure context, so a plain-HTTP LAN address has none.
      if (!navigator.clipboard) { toast.error('Could not copy. Select the text and copy it instead.'); return; }
      navigator.clipboard.writeText(text).then(() => setCopied(true), () => toast.error('Could not copy. Select the text and copy it instead.'));
    }}>
    {copied ? 'Copied' : 'Copy'}
  </Button>;
}

function Snippet({ title, text }: { title: string; text: string }) {
  return <div className="py-3 first:pt-0 last:pb-0">
    <div className="flex items-center justify-between gap-3">
      <h4 className="text-sm font-medium">{title}</h4>
      <CopyButton text={text} label={`Copy ${title}`} />
    </div>
    <pre className="mt-2 overflow-x-auto rounded-md bg-surface-sunken p-2.5 text-xs"><code>{text}</code></pre>
  </div>;
}

function BrowserExtensionAddress({ baseUrl }: { baseUrl: string }) {
  const local = new URL(baseUrl);
  if (!LOOPBACK_HOSTS.has(local.hostname)) return null;
  const address = local.origin;
  return <section aria-labelledby="extension-address-heading" className="rounded-lg border border-line bg-background p-4 sm:p-5">
    <h3 id="extension-address-heading" className="text-sm font-semibold">Browser extension</h3>
    <p className="mt-1 text-xs text-soft">Choose Use OpenReader Desktop in the browser extension and paste this address.</p>
    <div className="mt-3 flex items-center gap-2">
      <code className="min-w-0 flex-1 break-all rounded-md bg-surface-sunken px-2.5 py-1.5 text-sm">{address}</code>
      <CopyButton text={address} label="Copy Desktop address" />
    </div>
  </section>;
}

/**
 * The MCP address comes from the server's BASE_URL, never window.location:
 * OAuth compares the issuer exactly, so an address reached through another
 * hostname or proxy would fail.
 */
function McpAddress({ baseUrl, canApprove }: { baseUrl: string; canApprove: boolean }) {
  const address = `${baseUrl.replace(/\/$/, '')}/api/mcp`;
  const loopback = LOOPBACK_HOSTS.has(new URL(address).hostname);
  const json = JSON.stringify({ mcpServers: { openreader: { url: address } } }, null, 2);
  return <>
    <section aria-labelledby="mcp-address-heading" className="rounded-lg border border-line bg-background p-4 sm:p-5">
      <h3 id="mcp-address-heading" className="text-sm font-semibold">MCP address</h3>
      <div className="mt-3 flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-md bg-surface-sunken px-2.5 py-1.5 text-sm">{address}</code>
        <CopyButton text={address} label="Copy MCP address" />
      </div>
      {loopback && <p className="mt-2 text-xs text-soft">Only apps on this computer can reach this address. Hosted connectors need a public HTTPS address.</p>}
      {!canApprove && <p className="mt-2 text-xs text-soft">Approving an app needs a registered account.</p>}
    </section>
    {canApprove && <section aria-labelledby="mcp-setup-heading" className="rounded-lg border border-line bg-background p-4 sm:p-5">
      <div className="flex items-center justify-between gap-3">
        <h3 id="mcp-setup-heading" className="text-sm font-semibold">Quick setup</h3>
        <a href={MCP_DOCS_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-accent underline-offset-2 hover:underline">
          Other clients<ExternalLinkIcon className="h-3 w-3" aria-hidden />
        </a>
      </div>
      <div className="mt-3 divide-y divide-line">
        <Snippet title="Claude Code" text={`claude mcp add --transport http openreader ${address}`} />
        <Snippet title="JSON config" text={json} />
        {!loopback && <div className="py-3 last:pb-0">
          <h4 className="text-sm font-medium">Connectors</h4>
          <p className="mt-1 text-xs text-soft">In claude.ai, Claude Desktop or another assistant with connectors, add a custom connector with the MCP address.</p>
        </div>}
      </div>
    </section>}
  </>;
}

/** The default for books the user has not set one by one with the reader's eye switch. */
function ReaderSharingDefaultRow() {
  const { readerSharing, updateConfigKey } = useConfig();
  return <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-background p-4 sm:p-5">
    <div className="min-w-0">
      <div className="text-sm font-medium">Share books with apps</div>
      <p className="text-xs text-soft">Each book&apos;s eye switch in the reader overrides this.</p>
    </div>
    <SegmentedControl ariaLabel="Share books with apps" value={readerSharing} options={SHARING_OPTIONS} className="grid-cols-3"
      onChange={value => { void updateConfigKey('readerSharing', value).catch(() => toast.error('Could not save sharing')); }} />
  </div>;
}

type App = { id: string; name: string; verifiedDomain: string | null; logoUrl: string | null; redirectDestinations: string[]; scopes: string[]; createdAt: number };
function ApprovedApps() {
  const { data: session } = useAuthSession();
  const client = useQueryClient();
  const key = ['connected-apps', session?.user.id];
  const query = useQuery({ queryKey: key, enabled: !!session?.user && !session.user.isAnonymous,
    queryFn: ({ signal }) => requestJson<{ data: App[] }>('/api/user/connected-apps', { signal }, 'Unable to load connected apps') });
  const disconnect = useMutation({ mutationFn: (id: string) => requestJson(`/api/user/connected-apps/${encodeURIComponent(id)}`, { method: 'DELETE' }, 'Unable to disconnect app'),
    onSuccess: () => client.invalidateQueries({ queryKey: key }) });
  return <><section aria-labelledby="approved-apps-heading" className="rounded-lg border border-line bg-background p-4 sm:p-5">
    <h3 id="approved-apps-heading" className="text-sm font-semibold">Approved apps</h3>
    <p className="mt-1 text-xs text-soft">Apps you approved share your compute limits. Disconnecting stops their access immediately.</p>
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
  </section>
  {query.data?.data.some(app => app.scopes.some(scope => READER_SCOPES.includes(scope))) && <ReaderSharingDefaultRow />}
  </>;
}

export function ConnectedAppsSettingsPanel() {
  const { data: session } = useAuthSession();
  const { baseUrl } = useAuthConfig();
  const canApprove = !!session?.user && !session.user.isAnonymous;
  const { available: extensionAvailable } = useBrowserExtensionBeta();
  const desktopShell = useSyncExternalStore(subscribeToDesktopShell, hasDesktopShell, noDesktopShell);
  return <div className="space-y-2">
    {extensionAvailable && <p className="rounded-md border border-line bg-surface px-3 py-2 text-sm">Save pages from the browser you already use. <Link href="/extension" className="font-semibold text-accent underline" target="_blank" rel="noopener noreferrer">Get the Browser Extension.</Link></p>}
    {baseUrl && canApprove && desktopShell && <BrowserExtensionAddress baseUrl={baseUrl} />}
    {baseUrl && <McpAddress baseUrl={baseUrl} canApprove={canApprove} />}
    {canApprove && <ApprovedApps />}
  </div>;
}
