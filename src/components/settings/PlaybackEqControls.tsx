'use client';

import { Button, RangeInput, SettingRow, Switch } from '@/components/ui';
import { useConfig } from '@/contexts/ConfigContext';
import { DEFAULT_PLAYBACK_EQ, PLAYBACK_EQ_GAIN_LIMIT_DB, type PlaybackEqSettings } from '@/lib/shared/playback-eq-settings';

const bands = [['lowDb', 'Low'], ['midDb', 'Mid'], ['highDb', 'High']] as const;

export function PlaybackEqControls() {
  const { playbackEq: values, updatePlaybackEq: update, playbackEqSaveFailed: saveFailed } = useConfig();
  return (
    <div role="group" aria-label="Playback EQ" className="border-b border-line-soft pb-3">
      <SettingRow label="Playback EQ" controlClassName="w-auto"
        info="Changes what you hear in the reader. Turning EQ on or off applies on the next Play. Saved audio and exports stay unchanged.">
        <Switch ariaLabel="Playback EQ" checked={values.enabled}
          onChange={enabled => update({ enabled })} />
      </SettingRow>
      {values.enabled && <>
        <div className="space-y-3 pb-2">
          {bands.map(([key, name]) => (
            <label key={key} className="grid grid-cols-[2.75rem_1fr_3.5rem] items-center gap-2 text-sm">
              <span>{name}</span>
              <RangeInput aria-label={`${name} EQ gain`} min={-PLAYBACK_EQ_GAIN_LIMIT_DB}
                max={PLAYBACK_EQ_GAIN_LIMIT_DB} step={1} value={values[key]}
                onChange={event => update({ [key]: event.target.valueAsNumber })} />
              <span className="text-right text-xs tabular-nums text-soft">
                {values[key] > 0 ? '+' : ''}{values[key]} dB
              </span>
            </label>
          ))}
        </div>
        <SettingRow label="Reduce harsh S sounds" controlClassName="w-auto"
          info="Softens sharp consonants without lowering all the highs.">
          <Switch ariaLabel="Reduce harsh S sounds" checked={values.deess}
            onChange={deess => update({ deess })} />
        </SettingRow>
        <Button type="button" onClick={() => update({ ...DEFAULT_PLAYBACK_EQ, enabled: true })}>Reset EQ</Button>
      </>}
      {saveFailed && <p role="alert" className="text-sm text-warning">Could not save Playback EQ settings.</p>}
    </div>
  );
}
