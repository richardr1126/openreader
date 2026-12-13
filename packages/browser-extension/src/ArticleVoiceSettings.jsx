import React, { useEffect, useState } from 'react';
import { resolveTtsProviderModelPolicy } from '@openreader/tts/provider-policy';
import { RangeField, Select, buttonClass } from '@openreader/ui';
import { rpc } from './browser.js';

function VoiceField({ label, options, value, onChange, disabled, placeholder }) {
  return <div className="grid min-w-0 gap-1 last:col-span-2">
    <span className="text-[11px] font-semibold text-soft">{label}</span>
    <Select
      aria-label={label}
      value={options.find(option => option.value === value)}
      options={options}
      onChange={option => onChange(option.value)}
      disabled={disabled}
      placeholder={placeholder}
      buttonClassName="min-h-8.5"
    />
  </div>;
}

function choices(items, id, label = id) {
  const options = items.map(item => ({ value: item.id, label: item.name || item.id }));
  if (id && !options.some(option => option.value === id)) {
    options.unshift({ value: id, label });
  }
  return options;
}

const same = (a, b) => a?.provider === b?.provider && a?.model === b?.model && a?.voice === b?.voice && a?.modelSpeed === b?.modelSpeed && !a?.resetModelSpeed;

export function ArticleVoiceSettings({ playerId, instance, accountId, connectionId, title }) {
  const [saved, setSaved] = useState(null);
  const [providers, setProviders] = useState([]);
  const [draft, setDraft] = useState(null);
  const [options, setOptions] = useState(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const owner = { playerId, origin: instance, accountId, connectionId };

  useEffect(() => {
    let current = true;
    rpc('articleVoiceSettings', owner).then(data => {
      if (!current) return;
      setSaved(data.settings);
      setDraft(data.settings);
      setProviders(data.providers);
    }).catch(error => { if (current) setProblem(error.status === 404 ? 'This OpenReader instance doesn’t support changing the voice here yet.' : error.message); });
    return () => { current = false; };
  }, [playerId, instance, accountId, connectionId]);

  const providerId = draft?.provider;
  const modelId = draft?.model;
  useEffect(() => {
    if (!providerId || !modelId || !saved?.editable) return;
    let current = true;
    rpc('articleVoiceOptions', { ...owner, provider: providerId, model: modelId }).then(value => {
      if (!current) return;
      const data = value.provider === providerId && value.model === modelId ? value.data : [];
      setOptions({ provider: providerId, model: modelId, data, unavailable: value.status === 'unreachable' });
      setDraft(previous => !previous.voice && data.length ? { ...previous, voice: data[0].id } : previous);
    }).catch(() => {
      if (current) setOptions({ provider: providerId, model: modelId, data: [], unavailable: true });
    });
    return () => { current = false; };
  }, [providerId, modelId, saved?.editable, playerId, instance, accountId, connectionId]);

  async function apply(selection, modelSpeed) {
    setBusy(true); setProblem(''); setNotice('');
    try {
      const updated = await rpc('putArticleVoice', { ...owner, selection, modelSpeed, expectedOverride: saved.override });
      setSaved(updated); setDraft(updated);
      setNotice(selection ? 'Voice saved for this article.' : 'This article now follows your default voice.');
    } catch (error) {
      if (error.status === 409) {
        const current = await rpc('articleVoiceSettings', owner).catch(() => null);
        if (current) { setSaved(current.settings); setDraft(current.settings); setProviders(current.providers); }
      }
      setProblem(error.message);
    } finally { setBusy(false); }
  }

  const provider = providers.find(value => value.id === providerId);
  const models = provider?.models ?? [];
  const isSavedModel = providerId === saved?.provider && modelId === saved?.model;
  const draftPolicy = provider && modelId
    ? resolveTtsProviderModelPolicy({ providerRef: providerId, providerType: provider.type, model: modelId }) : null;
  const maxModelSpeed = isSavedModel ? saved?.maxModelSpeed
    : saved?.modelSpeed !== undefined && draftPolicy?.supportsNativeModelSpeed ? draftPolicy.maxNativeModelSpeed : null;
  const baseModelSpeed = isSavedModel && !draft?.resetModelSpeed ? saved?.modelSpeed : saved?.defaultModelSpeed;
  const modelSpeed = Math.min(draft?.modelSpeed ?? baseModelSpeed ?? saved?.defaultModelSpeed ?? 1, maxModelSpeed ?? 1);
  const voices = options && options.provider === providerId && options.model === modelId ? options : null;
  return <div className="grid min-w-0 gap-2.5 border-t border-line-soft pt-2.5">
    <h2 className="text-[13px] font-semibold">Voice &amp; playback</h2>
    <p className="truncate text-xs text-soft" title={saved?.title || title}>{saved?.title || title}</p>
    {!saved && !problem && <p role="status" className="text-xs text-soft">Loading voice…</p>}
    {problem && <p role="alert" className="rounded-md border border-danger bg-danger-wash px-2.5 py-2 text-xs [overflow-wrap:anywhere]">{problem}</p>}
    {notice && <p role="status" className="glass-fill rounded-md px-2.5 py-2 text-xs [overflow-wrap:anywhere]">{notice}</p>}
    {saved && draft && (!saved.editable ? <p className="text-xs text-soft">{saved.voiceName} · {provider?.name || saved.provider}</p> : <>
      <div className="grid grid-cols-2 gap-2.5">
        <VoiceField label="Provider" options={choices(providers, providerId)} value={providerId} disabled={busy || providers.length === 0}
          onChange={id => {
            const next = providers.find(item => item.id === id);
            if (next && id !== providerId) { setNotice(''); setDraft({ provider: next.id, model: next.defaultModel, voice: '' }); }
          }} />
        <VoiceField label="Model" options={choices(models, modelId)} value={modelId} disabled={busy || !provider || models.length === 0}
          onChange={id => {
            if (id !== modelId) { setNotice(''); setDraft({ ...draft, model: id, voice: '', modelSpeed: undefined, resetModelSpeed: false }); }
          }} />
        <VoiceField label="Voice" options={choices(voices?.data ?? [], draft.voice, draft.voice === saved.voice ? saved.voiceName : draft.voice)}
          value={draft.voice} placeholder={!voices ? 'Loading voices…' : voices.unavailable ? 'Voices unavailable' : 'No voices available'}
          disabled={busy || !voices || voices.unavailable || voices.data.length === 0}
          onChange={id => { setNotice(''); setDraft({ ...draft, voice: id }); }} />
      </div>
      {maxModelSpeed != null && <RangeField
        label="Model speed"
        value={modelSpeed}
        min={0.5}
        max={maxModelSpeed}
        step={0.1}
        disabled={busy}
        formatter={value => `${value}×`}
        description="Changes how fast the voice speaks, not the player’s playback speed."
        action={isSavedModel && saved.override?.voiceSpeed !== undefined && !draft.resetModelSpeed
          ? <button type="button" className={buttonClass({ variant: 'ghost', size: 'sm' })} disabled={busy} onClick={() => {
            setNotice(''); setDraft({ ...draft, modelSpeed: undefined, resetModelSpeed: true });
          }}>Use default speed</button> : undefined}
        onChange={value => { setNotice(''); setDraft({ ...draft, modelSpeed: Number(value.toFixed(2)), resetModelSpeed: false }); }}
      />}
      {voices?.unavailable && <p role="status" className="text-xs text-soft">Couldn’t load voices from this provider.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={buttonClass({ variant: 'secondary' })} disabled={busy || !draft.voice || !voices || voices.unavailable || same(draft, saved)}
          onClick={() => apply({ provider: draft.provider, model: draft.model, voice: draft.voice },
            draft.resetModelSpeed ? null : maxModelSpeed != null && draft.modelSpeed !== undefined && (!isSavedModel || draft.modelSpeed !== saved.modelSpeed) ? modelSpeed : undefined)}>Apply to this article</button>
        {saved.overridden && <button type="button" className={buttonClass({ variant: 'ghost', size: 'sm' })} disabled={busy} onClick={() => apply(null, null)}>Reset to default</button>}
      </div>
    </>)}
  </div>;
}
