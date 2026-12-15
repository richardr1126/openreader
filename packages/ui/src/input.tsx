'use client';

import { forwardRef, type InputHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { cn } from './cn';
import { useFieldControl } from './field';
import { variants } from './variants';
import { motionColors } from './tokens';

export type InputControlSize = 'sm' | 'md' | 'lg';

const inputStyles = variants({
  base: cn('w-full border border-line bg-surface-sunken text-foreground placeholder:text-soft focus:border-accent-line focus:outline-hidden focus:ring-2 focus:ring-accent-line', motionColors),
  variants: {
    size: {
      sm: 'rounded-md px-2 py-1 text-xs',
      md: 'rounded-md px-2.5 py-1.5 text-sm',
      lg: 'rounded-lg px-3 py-2 text-sm',
    },
  },
  defaults: {
    size: 'md',
  },
});

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { controlSize?: InputControlSize }>(function Input({
  className,
  controlSize = 'md',
  ...props
}, ref) {
  const field = useFieldControl(props.id, props['aria-describedby']);
  return <input ref={ref} className={inputStyles({ size: controlSize, className })} {...props} {...field} />;
});

export function Textarea({
  className,
  controlSize = 'md',
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { controlSize?: InputControlSize }) {
  const field = useFieldControl(props.id, props['aria-describedby']);
  return <textarea className={inputStyles({ size: controlSize, className })} {...props} {...field} />;
}
