'use client';

import { Button, RangeInput, ResetButton, SettingRow, Switch } from '@openreader/ui';
import { useConfig } from '@/contexts/ConfigContext';
import { useBookPlaybackEq } from '@/hooks/audio/useBookPlaybackEqPreferences';
import { DEFAULT_PLAYBACK_EQ, PLAYBACK_EQ_GAIN_LIMIT_DB, resolvePlaybackEq, type PlaybackEqOverride, type PlaybackEqSettings } from '@/lib/shared/playback-eq-settings';

const bands = [['lowDb', 'Low'], ['midDb', 'Mid'], ['highDb', 'High']] as const;

export function PlaybackEqControls() {
  const { playbackEq: values, updatePlaybackEq: update, playbackEqSaveFailed: saveFailed } = useConfig();
  return <EqControls values={values} update={update} saveFailed={saveFailed} />;
}

export function BookPlaybackEqControls() {
  const { playbackEq: defaults } = useConfig();
  const { overrides, update, reset, saveFailed } = useBookPlaybackEq();
  return <EqControls values={resolvePlaybackEq(defaults, overrides)} update={update}
    overrides={overrides} reset={reset} saveFailed={saveFailed} />;
}

function EqControls({ values, update, saveFailed, overrides, reset }: {
  values: PlaybackEqSettings;
  update: (patch: PlaybackEqOverride) => void;
  saveFailed: boolean;
  overrides?: PlaybackEqOverride;
  reset?: () => void;
}) {
  const resetField = (key: keyof PlaybackEqSettings, label: string) => overrides?.[key] !== undefined
    ? <ResetButton label={`Use global ${label}`} onClick={() => update({ [key]: undefined })} /> : null;
  return (
    <div role="group" aria-label="Playback EQ" className="space-y-2">
      <SettingRow label="Playback EQ" controlClassName="w-auto"
        labelAction={resetField('enabled', 'Playback EQ')}
        info={`${overrides ? 'This book follows your global EQ until you change a setting. Use the reset buttons to inherit it again. ' : ''}Changes what you hear in the reader. Turning EQ on or off applies on the next Play. Saved audio and exports stay unchanged.`}>
        <Switch ariaLabel="Playback EQ" checked={values.enabled}
          onChange={enabled => update({ enabled })} />
      </SettingRow>
      {values.enabled && <>
        <div className="space-y-3 pb-2">
          {bands.map(([key, name]) => (
            <div key={key} className={`grid ${overrides ? 'grid-cols-[4.25rem_1fr_3.5rem]' : 'grid-cols-[2.75rem_1fr_3.5rem]'} items-center gap-2 text-sm`}>
              <span className="flex items-center gap-1">{name}{resetField(key, `${name} EQ gain`)}</span>
              <RangeInput aria-label={`${name} EQ gain`} min={-PLAYBACK_EQ_GAIN_LIMIT_DB}
                max={PLAYBACK_EQ_GAIN_LIMIT_DB} step={1} value={values[key]}
                onChange={event => update({ [key]: event.target.valueAsNumber })} />
              <span className="text-right text-xs tabular-nums text-soft">
                {values[key] > 0 ? '+' : ''}{values[key]} dB
              </span>
            </div>
          ))}
        </div>
        <SettingRow label="Reduce harsh S sounds" controlClassName="w-auto"
          labelAction={resetField('deess', 'Reduce harsh S sounds')}
          info="Softens sharp consonants without lowering all the highs.">
          <Switch ariaLabel="Reduce harsh S sounds" checked={values.deess}
            onChange={deess => update({ deess })} />
        </SettingRow>
        {!overrides && <Button type="button" onClick={() => update({ ...DEFAULT_PLAYBACK_EQ, enabled: true })}>Reset EQ</Button>}
      </>}
      {overrides && Object.keys(overrides).length > 0 && <Button type="button" onClick={reset}>Use global EQ</Button>}
      {saveFailed && <p role="alert" className="text-sm text-warning">{overrides ? 'Could not confirm Playback EQ settings. Reopen the book to check them.' : 'Could not save Playback EQ settings.'}</p>}
    </div>
  );
}
