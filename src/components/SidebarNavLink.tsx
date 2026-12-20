import Link from 'next/link';
import { forwardRef, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { SidebarNavItemContent, sidebarNavItemClass } from '@openreader/ui';

type SidebarNavLinkProps = ComponentPropsWithoutRef<typeof Link> & {
  active?: boolean;
  icon?: ReactNode;
  label?: ReactNode;
  count?: number;
  countClassName?: string;
  trailing?: ReactNode;
  isDropTarget?: boolean;
  compact?: boolean;
};

/** A Next.js link styled as a kit sidebar item. It lives in the app because the kit cannot import Next. */
export const SidebarNavLink = forwardRef<HTMLAnchorElement, SidebarNavLinkProps>(function SidebarNavLink({
  active = false,
  icon,
  label,
  count,
  countClassName,
  trailing,
  isDropTarget = false,
  className,
  compact = false,
  children,
  ...props
}, ref) {
  return (
    <Link
      ref={ref}
      aria-current={active ? 'page' : undefined}
      className={sidebarNavItemClass({ active, compact, isDropTarget, className })}
      {...props}
    >
      <SidebarNavItemContent
        active={active}
        compact={compact}
        icon={icon}
        label={label}
        count={count}
        countClassName={countClassName}
        trailing={trailing}
      >
        {children}
      </SidebarNavItemContent>
    </Link>
  );
});
