'use client';

import { createContext, useContext, useId, type InputHTMLAttributes, type ReactNode } from 'react';
import { InfoCircleIcon, RefreshIcon } from './icons';
import { cn } from './cn';
import { RangeInput } from './range';
import { Switch } from './switch';
import { Tooltip } from './tooltip';

type FieldIds = { controlId: string; hintId?: string };

/** The ids a field's label and hint use, so its Input or Textarea can be named and described by them. */
const FieldContext = createContext<FieldIds | null>(null);

/** Joins description ids, leaving out empty ones. */
export function describedBy(...ids: Array<string | undefined>): string | undefined {
  const joined = ids.filter(Boolean).join(' ');
  return joined || undefined;
}

/**
 * A control's id and description inside a Field. The Field's id names the
 * control, so its label always points at it; set an id on the Field, not the
 * control. Outside a Field the control keeps its own id.
 */
export function useFieldControl(id: string | undefined, ariaDescribedBy: string | undefined) {
  const field = useContext(FieldContext);
  return {
    id: field?.controlId ?? id,
    'aria-describedby': describedBy(ariaDescribedBy, field?.hintId),
  };
}

export function Field({
  id,
  label,
  hint,
  action,
  className,
  children,
}: {
  /** The control's id, when it needs a particular one. */
  id?: string;
  label?: string;
  hint?: string;
  /** A small link or button on the label's line, such as "Get a key". */
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = useId();
  const labelElement = label ? <label htmlFor={controlId} className="block text-[11px] font-semibold uppercase tracking-wide text-faint">{label}</label> : null;
  return (
    <FieldContext.Provider value={{ controlId, hintId: hint ? hintId : undefined }}>
      <div className={cn('space-y-1', className)}>
        {action ? (
          <div className="flex items-center justify-between gap-3">
            {labelElement}
            <span className="text-xs">{action}</span>
          </div>
        ) : labelElement}
        {children}
        {hint ? <p id={hintId} className="text-[11px] text-faint">{hint}</p> : null}
      </div>
    </FieldContext.Provider>
  );
}

/** A theme-tinted square that holds a row's icon, as in iOS grouped lists. */
export function RowIcon({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent-wash text-accent [&>svg]:h-4 [&>svg]:w-4',
        className,
      )}
    >
      {children}
    </span>
  );
}

/**
 * An ⓘ button beside a row label whose explanation shows as a tooltip: on hover
 * or keyboard focus like an icon button's label, or pinned by a press, which
 * is how touch screens reach it. Rows stay one line while the detail remains
 * a glance away. Plain-text detail is also the button's accessible description.
 */
export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    // Rows can sit inside clickable summaries; the press stays with the tip.
    <span className="inline-flex" onClick={(event) => event.stopPropagation()}>
    <Tooltip label={children} pressToggles>
      <button
        type="button"
        aria-label={`About ${label}`}
        aria-description={typeof children === 'string' ? children : undefined}
        className="inline-flex h-5 w-5 items-center justify-center rounded-full text-faint transition-colors duration-fast ease-standard hover:text-accent focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
      >
        <InfoCircleIcon className="h-4 w-4" />
      </button>
    </Tooltip>
    </span>
  );
}

/**
 * Beside a row's label while its value differs from what it would fall back
 * to: the app default in a book, the built-in default in app settings. Every
 * resettable row uses this one control so restore looks and reads the same.
 */
export function ResetButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick}
      className="inline-flex h-5 w-5 shrink-0 animate-scale-in items-center justify-center rounded-full bg-accent-wash text-accent transition-colors hover:bg-accent hover:text-background focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 motion-reduce:animate-none">
      <RefreshIcon className="h-3 w-3" aria-hidden />
    </button>
  );
}

function RowLabel({ id, label, info, action }: { id?: string; label: string; info?: ReactNode; action?: ReactNode }) {
  return (
    <span className="flex items-center gap-1">
      <span id={id} className="text-sm font-medium leading-5 text-foreground">{label}</span>
      {action}
      {info ? <InfoTip label={label}>{info}</InfoTip> : null}
    </span>
  );
}

/**
 * A labelled setting inside a `Section variant="group"`: text on the left, the
 * control on the right (or below it when `stacked`). `meta` is a quiet line
 * under the description, e.g. where the current value came from; `info` sits
 * behind an ⓘ button beside the label.
 */
export function SettingRow({
  label,
  labelAction,
  icon,
  description,
  info,
  meta,
  stacked = false,
  controlClassName = 'w-[min(15rem,60%)]',
  children,
}: {
  label: string;
  labelAction?: ReactNode;
  icon?: ReactNode;
  description?: ReactNode;
  info?: ReactNode;
  meta?: ReactNode;
  stacked?: boolean;
  controlClassName?: string;
  children: ReactNode;
}) {
  const text = (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      {icon ? <RowIcon>{icon}</RowIcon> : null}
      <div className="min-w-0 flex-1 space-y-0.5">
        <RowLabel label={label} info={info} action={labelAction} />
        {description ? <span className="block text-xs leading-4 text-soft">{description}</span> : null}
        {meta ? <span className="block text-[11px] leading-4 text-faint">{meta}</span> : null}
      </div>
    </div>
  );
  if (stacked) {
    return (
      <div className="space-y-2">
        {text}
        {children}
      </div>
    );
  }
  return (
    <div className="flex items-center justify-between gap-3">
      {text}
      <div className={cn('shrink-0', controlClassName)}>{children}</div>
    </div>
  );
}

export function ToggleRow({
  label,
  icon,
  description,
  info,
  checked,
  onChange,
  disabled = false,
  meta,
  variant = 'card',
}: {
  label: string;
  icon?: ReactNode;
  description?: string;
  info?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  meta?: ReactNode;
  variant?: 'card' | 'flat' | 'plain';
}) {
  const labelId = useId();
  const descId = useId();
  const rowClass =
    variant === 'plain'
      ? ''
      : variant === 'flat'
        ? 'px-0.5 pt-1 pb-2 border-b border-line-soft last:border-b-0 transition-colors duration-fast ease-standard'
        : 'glass-fill rounded-md px-2.5 py-1.5 transition-colors duration-fast ease-standard';
  const handleTextToggle = () => {
    if (!disabled) onChange(!checked);
  };
  return (
    <div className={rowClass}>
      <div className={cn('flex gap-2.5', variant === 'plain' || icon ? 'items-center' : 'items-start')}>
        {icon ? <RowIcon className="mr-0.5">{icon}</RowIcon> : null}
        <div
          className={cn('flex-1 min-w-0 space-y-0.5', disabled ? '' : 'cursor-pointer')}
          onClick={handleTextToggle}
        >
          <RowLabel id={labelId} label={label} info={info} />
          {description ? <span id={descId} className="block text-xs leading-4 text-soft">{description}</span> : null}
          {meta ? <span className="block text-[11px] leading-4 text-faint">{meta}</span> : null}
        </div>
        <Switch
          checked={checked}
          onChange={onChange}
          disabled={disabled}
          size="md"
          ariaLabelledBy={labelId}
          ariaDescribedBy={description ? descId : undefined}
        />
      </div>
    </div>
  );
}

type RangeFieldProps = {
  label: string;
  action?: ReactNode;
  value: number;
  min: number;
  max: number;
  step: number;
  description?: string;
  valueWidth?: string;
  formatter?: (value: number) => string;
  onChange: (value: number) => void;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'min' | 'max' | 'step' | 'type' | 'className'>;

export function RangeField({
  label,
  action,
  value,
  min,
  max,
  step,
  description,
  valueWidth = 'w-10',
  formatter = (next) => String(next),
  onChange,
  id,
  ...inputProps
}: RangeFieldProps) {
  const generatedId = useId();
  const descriptionId = useId();
  const inputId = id ?? generatedId;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={inputId} className="text-sm font-medium text-foreground">{label}</label>
        <div className="flex items-center gap-1.5">
          <span className={cn(valueWidth, 'text-sm text-right text-soft tabular-nums')}>
            {formatter(value)}
          </span>
          {action}
        </div>
      </div>
      <RangeInput
        id={inputId}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        {...inputProps}
        aria-describedby={describedBy(inputProps['aria-describedby'], description ? descriptionId : undefined)}
      />
      {description ? <p id={descriptionId} className="text-xs text-faint">{description}</p> : null}
    </div>
  );
}

export function CheckItem({
  label,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const labelId = useId();
  const handleTextToggle = () => {
    if (!disabled) onChange(!checked);
  };
  return (
    <div className="flex items-center justify-between gap-2 py-0.5 group">
      <span
        id={labelId}
        onClick={handleTextToggle}
        className={cn(
          'flex-1 min-w-0 truncate text-xs leading-4 text-foreground select-none transition-colors duration-fast ease-standard group-hover:text-accent',
          disabled ? '' : 'cursor-pointer',
        )}
      >
        {label}
      </span>
      <Switch checked={checked} onChange={onChange} disabled={disabled} size="sm" ariaLabelledBy={labelId} />
    </div>
  );
}
