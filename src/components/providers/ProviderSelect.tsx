'use client';

import { CheckIcon } from '@openreader/ui/icons';
import { Select } from '@openreader/ui';
import { isLocalTtsProviderType, type TtsProviderId } from '@openreader/tts/provider-catalog';
import { ProviderLogo } from './provider-brands';

export interface ProviderSelectOption {
  id: string;
  name: string;
  providerType: TtsProviderId;
}

const groupOf = (option: ProviderSelectOption) =>
  isLocalTtsProviderType(option.providerType) ? 'Local models' : 'External providers';

/** A shared-provider picker, local models first, each provider with its logo. */
export function ProviderSelect({
  value,
  options,
  onChange,
  'aria-label': ariaLabel,
}: {
  value: ProviderSelectOption | undefined;
  options: readonly ProviderSelectOption[];
  onChange: (option: ProviderSelectOption) => void;
  'aria-label': string;
}) {
  const ordered = [
    ...options.filter((option) => isLocalTtsProviderType(option.providerType)),
    ...options.filter((option) => !isLocalTtsProviderType(option.providerType)),
  ];
  return (
    <Select
      value={value}
      options={ordered}
      onChange={onChange}
      getOptionKey={(option) => option.id}
      getOptionGroup={groupOf}
      aria-label={ariaLabel}
      optionInset="none"
      showCheckmark={false}
      chevronClassName="h-4 w-4 text-muted"
      optionsClassName="max-h-72"
      renderValue={(option) => (
        <span className="flex min-w-0 items-center gap-2">
          <ProviderLogo providerType={option.providerType} size="sm" />
          <span className="truncate">{option.name}</span>
        </span>
      )}
      renderOption={(option, { selected }) => (
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <ProviderLogo providerType={option.providerType} size="sm" />
          <span className={`min-w-0 flex-1 truncate ${selected ? 'font-medium' : 'font-normal'}`}>{option.name}</span>
          {selected ? <CheckIcon className="h-4 w-4 shrink-0" aria-hidden="true" /> : null}
        </span>
      )}
    />
  );
}
