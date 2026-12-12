'use client';

import { Select as BaseSelect } from '@base-ui/react/select';
import type { Key, ReactNode } from 'react';
import { cn } from './cn';
import { CheckIcon, ChevronUpDownIcon } from './icons';
import { POPUP_PORTAL_ATTRIBUTE, placementProps, popupMotion, usePopupContainer, type PopupPlacement } from './portal';
import { focusRing } from './tokens';

const triggerTones = {
  default:
    'relative flex w-full items-center rounded-md border border-line bg-surface-sunken py-1.5 pl-2.5 pr-9 text-left text-sm text-foreground hover:border-accent-line hover:bg-accent-wash data-[popup-open]:border-accent-line',
  toolbar:
    'inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-1 text-xs text-foreground hover:border-accent-line hover:bg-accent-wash hover:text-accent data-[popup-open]:border-accent-line data-[popup-open]:text-accent',
} as const;

const itemTones = {
  default:
    'relative flex cursor-default select-none items-center rounded-md py-1.5 text-sm text-foreground outline-hidden transition-colors duration-fast ease-standard data-[highlighted]:bg-accent-wash data-[selected]:font-medium data-[disabled]:text-faint',
  toolbar:
    'relative flex cursor-default select-none items-center rounded-md px-2 py-1 text-xs text-foreground outline-hidden transition-colors duration-fast ease-standard data-[highlighted]:bg-accent-wash data-[highlighted]:text-accent data-[selected]:font-medium data-[selected]:text-accent',
} as const;

/**
 * Secondary line inside a `Select` option. It inherits the option's text color
 * (dimmed), so it stays legible on every option background; never give it a
 * fixed `text-muted`/`text-soft`.
 */
export function SelectOptionDetail({ className, children }: { className?: string; children: ReactNode }) {
  return <span className={cn('block text-xs opacity-80', className)}>{children}</span>;
}

export type SelectOption = {
  value: string;
  label: string;
};

function defaultKey(option: unknown): Key {
  if (typeof option === 'string' || typeof option === 'number') return option;
  const record = option as Record<string, unknown>;
  return String(record.value ?? record.id ?? record.label);
}

function defaultRender(option: unknown): ReactNode {
  if (typeof option === 'string' || typeof option === 'number') return String(option);
  const record = option as Record<string, unknown>;
  return String(record.label ?? record.name ?? record.value ?? record.id ?? '');
}

export function Select<T = SelectOption>({
  value,
  onChange,
  options,
  getOptionKey = defaultKey,
  getOptionGroup,
  renderValue = defaultRender,
  renderOption,
  placeholder = 'Select',
  disabled,
  tone = 'default',
  placement = 'bottom start',
  buttonClassName,
  optionsClassName,
  optionInset = 'check',
  optionItemClassName,
  showCheckmark = true,
  showChevron = true,
  chevronClassName = 'h-5 w-5 text-soft',
  'aria-label': ariaLabel,
}: {
  value: T | undefined;
  onChange: (value: T) => void;
  options: readonly T[];
  getOptionKey?: (option: T) => Key;
  /** Group label for an option. Labels show only when there is more than one group. */
  getOptionGroup?: (option: T) => string;
  renderValue?: (option: T) => ReactNode;
  renderOption?: (option: T, state: { selected: boolean }) => ReactNode;
  placeholder?: ReactNode;
  disabled?: boolean;
  tone?: 'default' | 'toolbar';
  placement?: PopupPlacement;
  buttonClassName?: string;
  optionsClassName?: string;
  optionInset?: 'check' | 'none';
  optionItemClassName?: string;
  showCheckmark?: boolean;
  showChevron?: boolean;
  chevronClassName?: string;
  /** Required: a combobox takes no name from its value text. */
  'aria-label': string;
}) {
  const container = usePopupContainer();
  const optionRenderer = renderOption ?? ((option: T) => renderValue(option));
  const selectedKey = value === undefined ? undefined : getOptionKey(value);
  const toolbar = tone === 'toolbar';
  const inset = toolbar ? 'none' : optionInset;

  const groups: { label: string; options: T[] }[] = [];
  for (const option of options) {
    const label = getOptionGroup?.(option) ?? '';
    const group = groups.find((entry) => entry.label === label);
    if (group) group.options.push(option);
    else groups.push({ label, options: [option] });
  }
  const labelled = groups.length > 1;

  const renderItem = (option: T) => {
    const key = getOptionKey(option);
    const selected = key === selectedKey;
    return (
      <BaseSelect.Item
        key={key}
        value={key}
        className={cn(itemTones[tone], !toolbar && (inset === 'check' ? 'pl-9 pr-3' : 'px-2.5'), optionItemClassName)}
      >
        {optionRenderer(option, { selected })}
        {showCheckmark && !toolbar && inset === 'check' ? (
          <BaseSelect.ItemIndicator className="absolute inset-y-0 left-0 flex items-center pl-3 text-accent">
            <CheckIcon className="h-4 w-4" aria-hidden="true" />
          </BaseSelect.ItemIndicator>
        ) : null}
      </BaseSelect.Item>
    );
  };

  return (
    // Items carry their keys, not the option objects: callers rebuild options on
    // every render, and new item values would reset keyboard navigation.
    <BaseSelect.Root<Key>
      value={selectedKey ?? null}
      onValueChange={(next) => {
        const option = next === null ? undefined : options.find((candidate) => getOptionKey(candidate) === next);
        if (option !== undefined) onChange(option);
      }}
      disabled={disabled}
      modal={false}
    >
      <BaseSelect.Trigger
        aria-label={ariaLabel}
        className={cn(
          triggerTones[tone],
          focusRing,
          'cursor-pointer outline-hidden transition-colors duration-fast ease-standard data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
          buttonClassName,
        )}
      >
        <span className={cn('block truncate', value === undefined && 'text-soft')}>
          {value === undefined ? placeholder : renderValue(value)}
        </span>
        {showChevron ? (
          <span className={cn('pointer-events-none flex items-center', toolbar ? 'shrink-0' : 'absolute inset-y-0 right-0 pr-2')}>
            <ChevronUpDownIcon className={toolbar ? 'h-3 w-3 opacity-60' : chevronClassName} aria-hidden="true" />
          </span>
        ) : null}
      </BaseSelect.Trigger>
      <BaseSelect.Portal container={container} {...{ [POPUP_PORTAL_ATTRIBUTE]: '' }}>
        <BaseSelect.Positioner
          {...placementProps(placement, 4)}
          alignItemWithTrigger={false}
          className="z-50 outline-hidden"
        >
          <BaseSelect.Popup
            className={cn(
              'glass-pane rounded-lg p-1 outline-hidden',
              toolbar ? 'min-w-32' : 'min-w-(--anchor-width)',
              popupMotion,
              optionsClassName,
            )}
          >
            <BaseSelect.List className="max-h-[min(15rem,var(--available-height))] overflow-y-auto overscroll-contain">
              {groups.map((group) => labelled ? (
                <BaseSelect.Group key={group.label}>
                  <BaseSelect.GroupLabel className="px-2.5 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-faint first:pt-1">
                    {group.label}
                  </BaseSelect.GroupLabel>
                  {group.options.map(renderItem)}
                </BaseSelect.Group>
              ) : group.options.map(renderItem))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
