import { DocumentList } from '@/components/doclist/DocumentList';
import type { UploadRequest } from '@/components/doclist/useDocumentListController';
import { SettingsIcon } from '@openreader/ui/icons';
import { SidebarNavLink } from '@/components/SidebarNavLink';
import { UserMenu } from '@/components/auth/UserMenu';
import { DesktopRestartToUpdateItem } from '@/components/layout/DesktopUpdateItems';

const Brand = () => (
  <div className="flex items-center gap-2 min-w-0">
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img src="/icon.svg" alt="" className="w-5 h-5 shrink-0" aria-hidden="true" />
    <h1 className="hidden sm:block text-xs sm:text-sm font-bold truncate text-foreground tracking-tight">
      OpenReader
    </h1>
  </div>
);

export function HomeContent({ uploadTo }: { uploadTo?: UploadRequest } = {}) {
  const appActions = (
    <div className="flex flex-col gap-1.5 w-full">
      <DesktopRestartToUpdateItem />
      <SidebarNavLink
        href="/app/settings"
        compact
        aria-label="Settings"
        tone="footer"
        icon={<SettingsIcon className="h-3.5 w-3.5" />}
        label="Settings"
      />
      <UserMenu variant="sidebar" />
    </div>
  );

  return (
    <div className="w-full h-full">
      <DocumentList brand={<Brand />} appActions={appActions} uploadTo={uploadTo} />
    </div>
  );
}
