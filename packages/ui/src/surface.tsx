import type { HTMLAttributes, ReactNode } from 'react';
import { variants } from './variants';

export type SurfaceTone = 'default' | 'solid' | 'sunken' | 'transparent';
export type SurfaceElevation = 'none' | '1' | '2' | '3';
export type SurfaceRadius = 'sm' | 'md' | 'lg' | 'pill';

/**
 * A pane that floats over the page: dialogs, toasts, notices and progress.
 * Frosted glass with a specular rim, so the page shows through every one alike.
 */
export const floatingPane = 'glass-pane glass-rim rounded-lg';

export const surfaceStyles = variants({
  base: 'border text-foreground',
  variants: {
    tone: {
      default: 'border-line bg-surface',
      solid: 'border-line bg-surface-solid',
      sunken: 'border-line bg-surface-sunken',
      transparent: 'border-transparent bg-transparent',
    },
    elevation: {
      none: '',
      '1': 'shadow-elev-1',
      '2': 'shadow-elev-2',
      '3': 'shadow-elev-3',
    },
    radius: {
      sm: 'rounded-sm',
      md: 'rounded-sm',
      lg: 'rounded-md',
      pill: 'rounded-pill',
    },
  },
  defaults: {
    tone: 'default',
    elevation: 'none',
    radius: 'lg',
  },
});

export function Surface({
  children,
  className,
  tone = 'default',
  elevation = 'none',
  radius = 'lg',
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  children: ReactNode;
  tone?: SurfaceTone;
  elevation?: SurfaceElevation;
  radius?: SurfaceRadius;
}) {
  return (
    <div className={surfaceStyles({ tone, elevation, radius, className })} {...props}>
      {children}
    </div>
  );
}
