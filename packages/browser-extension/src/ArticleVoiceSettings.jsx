import React, { useEffect, useState } from 'react';
import { Select } from '../../../src/components/ui/select';
import { rpc } from './browser.js';

function VoiceField({ label, options, value, onChange, disabled, placeholder }) {
  return <div className="article-voice-field">
    <span className="article-voice-label">{label}</span>
    <Select
      aria-label={label}
      value={options.find(option => option.value === value)}
      options={options}
      onChange={option => onChange(option.value)}
      disabled={disabled}
      placeholder={placeholder}
      buttonClassName="article-voice-trigger"
      optionsClassName="article-voice-options"
      optionItemClassName="article-voice-option"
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

const same = (a, b) => a?.provider === b?.provider && a?.model === b?.model && a?.voice === b?.voice;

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

  async function apply(selection) {
    setBusy(true); setProblem(''); setNotice('');
    try {
      const updated = await rpc('putArticleVoice', { ...owner, selection });
      setSaved(updated); setDraft(updated);
      setNotice(selection ? 'Voice saved for this article.' : 'This article now follows your default voice.');
    } catch (error) {
      setProblem(error.message);
    } finally { setBusy(false); }
  }

  const provider = providers.find(value => value.id === providerId);
  const models = provider?.models ?? [];
  const voices = options && options.provider === providerId && options.model === modelId ? options : null;
  return <div className="stack article-voice">
    <h2>Voice &amp; playback</h2>
    <p className="muted" title={saved?.title || title}>{saved?.title || title}</p>
    {!saved && !problem && <p role="status" className="muted">Loading voice…</p>}
    {problem && <p role="alert" className="feedback error">{problem}</p>}
    {notice && <p role="status" className="feedback">{notice}</p>}
    {saved && draft && (!saved.editable ? <p className="muted">{saved.voiceName} · {provider?.name || saved.provider}</p> : <>
      <div className="article-voice-pickers">
        <VoiceField label="Provider" options={choices(providers, providerId)} value={providerId} disabled={busy || providers.length === 0}
          onChange={id => {
            const next = providers.find(item => item.id === id);
            if (next && id !== providerId) { setNotice(''); setDraft({ provider: next.id, model: next.defaultModel, voice: '' }); }
          }} />
        <VoiceField label="Model" options={choices(models, modelId)} value={modelId} disabled={busy || !provider || models.length === 0}
          onChange={id => {
            if (id !== modelId) { setNotice(''); setDraft({ ...draft, model: id, voice: '' }); }
          }} />
        <VoiceField label="Voice" options={choices(voices?.data ?? [], draft.voice, draft.voice === saved.voice ? saved.voiceName : draft.voice)}
          value={draft.voice} placeholder={!voices ? 'Loading voices…' : voices.unavailable ? 'Voices unavailable' : 'No voices available'}
          disabled={busy || !voices || voices.unavailable || voices.data.length === 0}
          onChange={id => { setNotice(''); setDraft({ ...draft, voice: id }); }} />
      </div>
      {voices?.unavailable && <p role="status" className="muted">Couldn’t load voices from this provider.</p>}
      <div className="row">
        <button type="button" disabled={busy || !draft.voice || !voices || voices.unavailable || same(draft, saved)}
          onClick={() => apply({ provider: draft.provider, model: draft.model, voice: draft.voice })}>Apply to this article</button>
        {saved.overridden && <button type="button" className="quiet" disabled={busy} onClick={() => apply(null)}>Reset to default</button>}
      </div>
    </>)}
  </div>;
}
