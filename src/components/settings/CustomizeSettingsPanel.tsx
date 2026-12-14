'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useConfig } from '@/contexts/ConfigContext';
import { getCustomThemeColors, type Corners, type CustomThemeColors, type PaneStyle, type TileNames, useTheme } from '@/contexts/ThemeContext';
import { CornerIcon, CoverNameIcon, GlassIcon, ImageIcon, KeyboardIcon, PlayerBarIcon, SidebarIcon, TopBarIcon } from '@openreader/ui/icons';
import { RangeInput, SaveBar, Section, SegmentedControl, SettingRow, Switch } from '@openreader/ui';
import { normalizeHighlightAppearance, normalizeTypography } from '@/lib/shared/reader-appearance';
import { getHighlightVisibility, resolveReaderPresentation, type ReaderPresentation } from '@/lib/shared/reader-presentation';
import type { AppConfigValues } from '@/types/config';
import type { ReaderType } from '@/types/user-state';
import { ReaderAppearanceSettings, type AppearanceDraft } from './ReaderAppearanceSettings';
import { ReaderPresentationControls } from './ReaderPresentationControls';
import { ThemePicker, type ThemeId } from './ThemePicker';

const cornerOptions = [{ value: 'sharp' as const, label: 'Sharp' }, { value: 'default' as const, label: 'Default' }, { value: 'round' as const, label: 'Round' }];
const paneOptions = [{ value: 'floating' as const, label: 'Floating' }, { value: 'docked' as const, label: 'Docked' }];
const tileNameOptions = [{ value: 'over' as const, label: 'Over cover' }, { value: 'under' as const, label: 'Under cover' }];
const formats = [{ value: 'pdf' as const, label: 'PDF' }, { value: 'epub' as const, label: 'EPUB' }];
const playbackKeys = [
  ['Space', 'Play or pause'], ['← →', 'Skip back or forward'],
  ['⇧← ⇧→', 'Previous or next page or section'], ['< >', 'Slower or faster'],
  ['C', 'Contents'], ['⇧B', 'Bookmarks and highlights'], ['B', 'Save or remove a bookmark'],
  ['H', 'Highlight the selection or current passage'], [',', 'Reader settings'], ['E', 'Export audiobook'],
  ['− =', 'Zoom out or in'],
];

type ThemeBaseline = { theme: ThemeId; colors: CustomThemeColors; corners: Corners; sidebarStyle: PaneStyle; headerStyle: PaneStyle; playerStyle: PaneStyle; glass: number; tileNames: TileNames };

/** Theme, display, typography, highlights and shortcuts: every look-and-feel default, saved together. */
export function CustomizeSettingsPanel() {
  const config = useConfig();
  const { theme, setTheme: applyTheme, applyCustomColors, corners, setCorners: applyCorners, tileNames, setTileNames: applyTileNames, sidebarStyle, setSidebarStyle: applySidebarStyle, headerStyle, setHeaderStyle: applyHeaderStyle, playerStyle, setPlayerStyle: applyPlayerStyle, glass, setGlass: applyGlass } = useTheme();
  const [customColors, setCustomColors] = useState<CustomThemeColors>(getCustomThemeColors);
  // Theme and interface choices preview live on the page; this holds what Discard (or leaving unapplied) restores.
  const [themeBaseline, setThemeBaseline] = useState<ThemeBaseline | null>(null);
  const savedAppearance = { typography: config.readerTypography, highlightAppearance: config.highlightAppearance, highlightVisibility: getHighlightVisibility(config) };
  const [appearanceDraft, setAppearance] = useState<AppearanceDraft | null>(null);
  const appearance = appearanceDraft ?? savedAppearance;
  const [format, setFormat] = useState<ReaderType>('pdf');
  const [readerDraft, setReaderDraft] = useState<Partial<AppConfigValues>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reader = { ...config, ...readerDraft };
  const appearanceDirty = JSON.stringify(appearance) !== JSON.stringify(savedAppearance);
  const readerDirty = Object.entries(readerDraft).some(([key, entry]) => entry !== config[key as keyof typeof config]);
  const themeDirty = themeBaseline !== null
    && (themeBaseline.theme !== theme || themeBaseline.corners !== corners || themeBaseline.tileNames !== tileNames || themeBaseline.sidebarStyle !== sidebarStyle || themeBaseline.headerStyle !== headerStyle || themeBaseline.playerStyle !== playerStyle || themeBaseline.glass !== glass || JSON.stringify(themeBaseline.colors) !== JSON.stringify(customColors));
  const dirty = appearanceDirty || readerDirty || themeDirty;

  const holdBaseline = () => setThemeBaseline((current) => current ?? { theme, colors: customColors, corners, sidebarStyle, headerStyle, playerStyle, glass, tileNames });
  const selectTheme = (next: ThemeId) => { holdBaseline(); applyTheme(next); };
  const changeCustomColors = (next: CustomThemeColors) => { holdBaseline(); setCustomColors(next); applyCustomColors(next); };
  const selectCorners = (next: Corners) => { holdBaseline(); applyCorners(next); };
  const selectSidebarStyle = (next: PaneStyle) => { holdBaseline(); applySidebarStyle(next); };
  const selectHeaderStyle = (next: PaneStyle) => { holdBaseline(); applyHeaderStyle(next); };
  const selectGlass = (next: number) => { holdBaseline(); applyGlass(next); };
  const selectPlayerStyle = (next: PaneStyle) => { holdBaseline(); applyPlayerStyle(next); };
  const selectTileNames = (next: TileNames) => { holdBaseline(); applyTileNames(next); };
  const restoreTheme = useCallback((baseline: ThemeBaseline) => {
    // Colors first: switching back to custom reads the stored custom colors.
    applyCustomColors(baseline.colors);
    applyTheme(baseline.theme);
    applyCorners(baseline.corners);
    applyTileNames(baseline.tileNames);
    applySidebarStyle(baseline.sidebarStyle);
    applyHeaderStyle(baseline.headerStyle);
    applyPlayerStyle(baseline.playerStyle);
    applyGlass(baseline.glass);
  }, [applyCustomColors, applyTheme, applyCorners, applyTileNames, applySidebarStyle, applyHeaderStyle, applyPlayerStyle, applyGlass]);
  const changePresentation = (change: Partial<ReaderPresentation>) => {
    const patch: Partial<AppConfigValues> = {};
    if (change.showsLayout !== undefined && format !== 'html') patch[format === 'pdf' ? 'pdfShowsLayout' : 'epubShowsLayout'] = change.showsLayout;
    if (change.viewType !== undefined) patch.viewType = change.viewType;
    if (change.epubTheme !== undefined) patch.epubTheme = change.epubTheme;
    setReaderDraft((current) => ({ ...current, ...patch }));
  };
  const discard = () => {
    if (themeBaseline) { restoreTheme(themeBaseline); setCustomColors(themeBaseline.colors); setThemeBaseline(null); }
    setAppearance(null); setReaderDraft({}); setError(null);
  };
  const save = async () => {
    setSaving(true); setError(null);
    try {
      const patch: Partial<AppConfigValues> = { ...readerDraft };
      if (appearanceDirty) Object.assign(patch, { readerTypography: normalizeTypography(appearance.typography), highlightAppearance: normalizeHighlightAppearance(appearance.highlightAppearance), ...appearance.highlightVisibility });
      if (Object.keys(patch).length) {
        const pending = config.updateConfig(patch);
        inFlightSave.current = pending;
        await pending;
      }
      setThemeBaseline(null); setAppearance(null); setReaderDraft({});
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save your changes.');
    } finally { inFlightSave.current = null; setSaving(false); }
  };
  // Leaving the panel drops unapplied edits, as every other settings draft does; that includes the theme preview.
  // A save still in flight decides instead: it keeps the theme, or restores it if it fails.
  const inFlightSave = useRef<Promise<void> | null>(null);
  const unappliedTheme = useRef<typeof themeBaseline>(null);
  const restoreOnLeave = useRef(restoreTheme);
  useEffect(() => {
    unappliedTheme.current = themeDirty ? themeBaseline : null;
    restoreOnLeave.current = restoreTheme;
  });
  useEffect(() => () => {
    const baseline = unappliedTheme.current;
    if (!baseline) return;
    const restore = () => restoreOnLeave.current(baseline);
    if (inFlightSave.current) inFlightSave.current.catch(restore); else restore();
  }, []);

  return <fieldset disabled={saving || !config.preferencesReady} className="min-w-0 space-y-6">
    <p className="text-xs text-soft">Defaults for every book. Each book can override its display, typography and highlights.</p>
    {error && <p role="alert" className="text-sm text-warning">{error}</p>}
    <Section title="Theme" variant="group">
      <div className="py-3!"><ThemePicker theme={theme} customColors={customColors} onSelect={selectTheme} onCustomColorsChange={changeCustomColors} /></div>
    </Section>
    <Section title="Interface" variant="group">
      <SettingRow label="Corners" icon={<CornerIcon />}>
        <SegmentedControl ariaLabel="Corners" value={corners} onChange={selectCorners} options={cornerOptions} className="grid-cols-3" />
      </SettingRow>
      <SettingRow label="Glass" icon={<GlassIcon />} meta={glass === 0 ? 'Solid' : `${glass}% liquid`}>
        <RangeInput aria-label="Glass" aria-valuetext={glass === 0 ? 'Solid' : `${glass}% liquid`}
          min={0} max={100} step={10} value={glass} onChange={(event) => selectGlass(Number(event.target.value))} />
      </SettingRow>
      <SettingRow label="Library and Settings sidebar" icon={<SidebarIcon />}>
        <SegmentedControl ariaLabel="Library and Settings sidebar" value={sidebarStyle} onChange={selectSidebarStyle} options={paneOptions} className="grid-cols-2" />
      </SettingRow>
      <SettingRow label="Top bar" icon={<TopBarIcon />}>
        <SegmentedControl ariaLabel="Top bar" value={headerStyle} onChange={selectHeaderStyle} options={paneOptions} className="grid-cols-2" />
      </SettingRow>
      <SettingRow label="Reader player bar" icon={<PlayerBarIcon />}>
        <SegmentedControl ariaLabel="Reader player bar" value={playerStyle} onChange={selectPlayerStyle} options={paneOptions} className="grid-cols-2" />
      </SettingRow>
      <SettingRow label="Grid and gallery names" icon={<CoverNameIcon />}>
        <SegmentedControl ariaLabel="Grid and gallery names" value={tileNames} onChange={selectTileNames} options={tileNameOptions} className="grid-cols-2" />
      </SettingRow>
    </Section>
    <ReaderPresentationControls readerType={format} value={resolveReaderPresentation(reader, format)} onChange={changePresentation}
      action={<SegmentedControl ariaLabel="Document format" value={format} onChange={setFormat} options={formats} className="w-32 grid-cols-2 [&>button]:py-0.5" />} />
    <ReaderAppearanceSettings value={appearance} onChange={setAppearance} />
    <Section title="Keyboard" variant="group">
      <SettingRow label="Keyboard shortcuts" icon={<KeyboardIcon />} controlClassName="w-auto">
        <Switch ariaLabel="Keyboard shortcuts" checked={reader.playbackShortcuts} onChange={(playbackShortcuts) => setReaderDraft((current) => ({ ...current, playbackShortcuts }))} />
      </SettingRow>
      {reader.playbackShortcuts && <dl aria-label="Reader keys" className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 text-xs text-soft">
        {playbackKeys.map(([keys, action]) => <div key={action} className="contents">
          <dt><kbd className="rounded border border-line-soft bg-surface px-1.5 py-0.5 font-mono text-[11px] text-foreground">{keys}</kbd></dt><dd>{action}</dd>
        </div>)}
      </dl>}
    </Section>
    <Section title="Remote content" variant="group">
      <SettingRow label="Load remote images" icon={<ImageIcon />} controlClassName="w-auto"
        info="Markdown documents can show images hosted online. Loading one tells its host that you opened the document.">
        <Switch ariaLabel="Load remote images" checked={reader.loadRemoteImages} onChange={(loadRemoteImages) => setReaderDraft((current) => ({ ...current, loadRemoteImages }))} />
      </SettingRow>
    </Section>
    {(dirty || saving) && <SaveBar saving={saving} onDiscard={discard} onSave={() => void save()} />}
  </fieldset>;
}
