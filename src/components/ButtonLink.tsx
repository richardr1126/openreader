import Link, { type LinkProps } from 'next/link';
import type { AnchorHTMLAttributes, ReactNode } from 'react';
import { buttonClass, type ButtonSize, type ButtonVariant } from '@openreader/ui';

/** A Next.js link styled as a kit button. It lives in the app because the kit cannot import Next. */
export function ButtonLink({
  variant = 'secondary',
  size = 'md',
  className,
  children,
  ...props
}: LinkProps & AnchorHTMLAttributes<HTMLAnchorElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  children: ReactNode;
}) {
  return (
    <Link className={buttonClass({ variant, size, className })} {...props}>
      {children}
    </Link>
  );
}
