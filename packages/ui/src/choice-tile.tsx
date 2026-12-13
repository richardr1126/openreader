import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cn } from './cn';
import { focusRing } from './tokens';

export function ChoiceTile({
  selected = false,
  children,
  className,
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  selected?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type={type}
      aria-pressed={selected}
      className={cn(
        'flex items-center gap-2 rounded-md border px-2 py-1.5 text-left',
        'glass-fill transition-[color,background-color,box-shadow,scale] duration-fast ease-spring enabled:active:scale-98',
        focusRing,
        selected ? 'border-accent-line bg-accent-wash' : 'border-transparent hover:border-accent-line',
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}
