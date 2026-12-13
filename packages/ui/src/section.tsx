import type { ReactNode } from 'react';

export function Section({
  title,
  subtitle,
  footer,
  children,
  action,
  variant = 'panel',
}: {
  title: string;
  subtitle?: ReactNode;
  /** Group only: a quiet note under the list, as in iOS section footers. */
  footer?: ReactNode;
  children: ReactNode;
  action?: ReactNode;
  variant?: 'panel' | 'flat' | 'group';
}) {
  if (variant === 'group') {
    return (
      <section className="space-y-1.5">
        <div className="flex min-h-5 items-center justify-between gap-3 px-1">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-faint">{title}</h3>
          {action ? <div className="shrink-0 text-xs text-faint">{action}</div> : null}
        </div>
        {subtitle ? <p className="px-1 text-xs text-soft">{subtitle}</p> : null}
        <div className="divide-y divide-line-soft rounded-xl border border-line-soft bg-surface-solid in-[.glass-pane]:glass-fill in-[.glass-pane]:border-transparent *:px-3 *:py-2.5">
          {children}
        </div>
        {footer ? <p className="px-1 text-xs leading-5 text-faint">{footer}</p> : null}
      </section>
    );
  }

  if (variant === 'flat') {
    return (
      <section className="space-y-2 pb-3 border-b border-line-soft last:border-b-0">
        <SectionHeading title={title} subtitle={subtitle} action={action} />
        {children}
      </section>
    );
  }

  return (
    <section className="overflow-hidden rounded-xl border border-line bg-surface in-[.glass-pane]:glass-fill in-[.glass-pane]:border-transparent">
      <div className="border-b border-line-soft bg-surface-solid in-[.glass-pane]:bg-transparent px-3 py-2">
        <SectionHeading title={title} subtitle={subtitle} action={action} />
      </div>
      <div className="px-3 py-2 space-y-2">{children}</div>
    </section>
  );
}

function SectionHeading({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        {subtitle ? <p className="text-xs text-soft mt-0.5">{subtitle}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
