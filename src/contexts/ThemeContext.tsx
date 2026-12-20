'use client';

import { createContext, useContext, useEffect, useState, ReactNode, useLayoutEffect } from 'react';

const THEMES = ['system', 'light', 'dark', 'ocean', 'forest', 'sunset', 'sea', 'mint', 'lavender', 'rose', 'sand', 'sky', 'slate', 'custom'] as const;
type Theme = (typeof THEMES)[number];

export interface CustomThemeColors {
  background: string;
  foreground: string;
  base: string;
  offbase: string;
  accent: string;
  secondaryAccent: string;
  muted: string;
}

const CUSTOM_THEME_STORAGE_KEY = 'customThemeColors';

const CORNERS = ['sharp', 'default', 'round'] as const;
export type Corners = (typeof CORNERS)[number];
const CORNERS_STORAGE_KEY = 'corners';

function readCorners(): Corners {
  const stored = localStorage.getItem(CORNERS_STORAGE_KEY) as Corners | null;
  return stored && CORNERS.includes(stored) ? stored : 'default';
}

const TILE_NAMES = ['over', 'under'] as const;
/** Where library tiles put a document's name: on glass over the cover, or under a whole cover. */
export type TileNames = (typeof TILE_NAMES)[number];
const TILE_NAMES_STORAGE_KEY = 'tileNames';

function readTileNames(): TileNames {
  const stored = localStorage.getItem(TILE_NAMES_STORAGE_KEY) as TileNames | null;
  return stored && TILE_NAMES.includes(stored) ? stored : 'over';
}

const PANE_STYLES = ['floating', 'docked'] as const;
/** Whether a pane floats inset from the window or docks to its edge. */
export type PaneStyle = (typeof PANE_STYLES)[number];
/** The library and Settings sidebars, the top bar, and the reader's player bar;
 *  each key is both the local storage key and the `data-*` attribute set on <html>. */
type DockablePane = 'sidebar' | 'header' | 'player';

function readPaneStyle(pane: DockablePane): PaneStyle {
  const stored = localStorage.getItem(pane) as PaneStyle | null;
  return stored && PANE_STYLES.includes(stored) ? stored : 'floating';
}

const GLASS_STORAGE_KEY = 'glass';
/** How liquid floating panes are, from 0 (solid) to 100 (clearest glass). */
export const DEFAULT_GLASS = 50;

/** Reads the stored glass level; the earlier Glass/Solid choice reads as the default or 0. */
function readGlass(): number {
  const stored = localStorage.getItem(GLASS_STORAGE_KEY);
  if (stored === 'off') return 0;
  const level = stored === null || stored === '' ? Number.NaN : Number(stored);
  return Number.isFinite(level) ? Math.min(100, Math.max(0, Math.round(level))) : DEFAULT_GLASS;
}

/** Solid at 0 (`data-glass="off"`); otherwise `--liquid` (0 to 1) on <html>, left unset at the default. */
function applyGlass(level: number): void {
  const root = document.documentElement;
  if (level === 0) root.setAttribute('data-glass', 'off');
  else root.removeAttribute('data-glass');
  if (level === 0 || level === DEFAULT_GLASS) root.style.removeProperty('--liquid');
  else root.style.setProperty('--liquid', String(level / 100));
}

/** Docks a pane through an attribute on <html>, so the pre-paint script can set it too. */
function applyPaneStyle(pane: DockablePane, style: PaneStyle): void {
  if (style === 'floating') document.documentElement.removeAttribute(`data-${pane}`);
  else document.documentElement.setAttribute(`data-${pane}`, style);
}

/** Sets the corner scale on <html>; Default leaves the attribute off. */
function applyCorners(corners: Corners): void {
  if (corners === 'default') document.documentElement.removeAttribute('data-corners');
  else document.documentElement.setAttribute('data-corners', corners);
}

const DEFAULT_CUSTOM_COLORS: CustomThemeColors = {
  background: '#1a1a2e',
  foreground: '#e0e0e0',
  base: '#16213e',
  offbase: '#0f3460',
  accent: '#e94560',
  secondaryAccent: '#f78da7',
  muted: '#7f8c8d',
};

export function getCustomThemeColors(): CustomThemeColors {
  if (typeof window === 'undefined') return DEFAULT_CUSTOM_COLORS;
  try {
    const stored = localStorage.getItem(CUSTOM_THEME_STORAGE_KEY);
    if (stored) return { ...DEFAULT_CUSTOM_COLORS, ...JSON.parse(stored) };
  } catch { /* ignore */ }
  return DEFAULT_CUSTOM_COLORS;
}

export function setCustomThemeColors(colors: CustomThemeColors): void {
  localStorage.setItem(CUSTOM_THEME_STORAGE_KEY, JSON.stringify(colors));
}

function applyCustomThemeVariables(colors: CustomThemeColors): void {
  const root = document.documentElement;
  root.style.setProperty('--background', colors.background);
  root.style.setProperty('--foreground', colors.foreground);
  root.style.setProperty('--base', colors.base);
  root.style.setProperty('--offbase', colors.offbase);
  root.style.setProperty('--accent', colors.accent);
  root.style.setProperty('--secondary-accent', colors.secondaryAccent);
  root.style.setProperty('--muted', colors.muted);
  root.style.setProperty('--prism-gradient', `linear-gradient(90deg, ${colors.accent}, ${colors.secondaryAccent}, ${colors.muted})`);
}

function clearCustomThemeVariables(): void {
  const root = document.documentElement;
  const vars = ['--background', '--foreground', '--base', '--offbase', '--accent', '--secondary-accent', '--muted', '--prism-gradient'];
  vars.forEach(v => root.style.removeProperty(v));
}

/** Returns true if the hex color is perceptually light (luminance > 0.5) */
function isLightColor(hex: string): boolean {
  const c = hex.replace('#', '');
  const r = parseInt(c.substring(0, 2), 16) / 255;
  const g = parseInt(c.substring(2, 4), 16) / 255;
  const b = parseInt(c.substring(4, 6), 16) / 255;
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
  return luminance > 0.5;
}

interface ThemeContextType {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  /** Call to live-update custom theme colors while the custom theme is active */
  applyCustomColors: (colors: CustomThemeColors) => void;
  corners: Corners;
  setCorners: (corners: Corners) => void;
  sidebarStyle: PaneStyle;
  setSidebarStyle: (style: PaneStyle) => void;
  headerStyle: PaneStyle;
  setHeaderStyle: (style: PaneStyle) => void;
  playerStyle: PaneStyle;
  setPlayerStyle: (style: PaneStyle) => void;
  glass: number;
  setGlass: (glass: number) => void;
  tileNames: TileNames;
  setTileNames: (tileNames: TileNames) => void;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

const getSystemTheme = () => {
  if (typeof window === 'undefined') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
};

const STATIC_LIGHT_THEMES: ReadonlySet<string> = new Set(['light', 'lavender', 'rose', 'sand', 'sky', 'slate']);

const getEffectiveTheme = (theme: Theme): Theme => {
  if (theme === 'system') {
    return getSystemTheme();
  }
  return theme;
};

const getColorScheme = (theme: Theme): string => {
  if (theme === 'custom') {
    return isLightColor(getCustomThemeColors().background) ? 'light' : 'dark';
  }
  return STATIC_LIGHT_THEMES.has(theme) ? 'light' : 'dark';
};

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>('system');
  const [corners, setCornersState] = useState<Corners>('default');
  const [sidebarStyle, setSidebarStyleState] = useState<PaneStyle>('floating');
  const [headerStyle, setHeaderStyleState] = useState<PaneStyle>('floating');
  const [playerStyle, setPlayerStyleState] = useState<PaneStyle>('floating');
  const [glass, setGlassState] = useState(DEFAULT_GLASS);
  const [tileNames, setTileNamesState] = useState<TileNames>('over');
  const [mounted, setMounted] = useState(false);

  // Initialize theme as early as possible to prevent flash
  useLayoutEffect(() => {
    const stored = localStorage.getItem('theme') as Theme;
    const initialTheme = stored && THEMES.includes(stored) ? stored : 'system';
    // Browser storage is only readable after mount; a layout effect applies it before paint.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTheme(initialTheme);
    const effectiveTheme = getEffectiveTheme(initialTheme);
    document.documentElement.classList.remove(...THEMES);
    document.documentElement.classList.add(effectiveTheme);
    document.documentElement.style.colorScheme = getColorScheme(effectiveTheme);
    if (effectiveTheme === 'custom') {
      applyCustomThemeVariables(getCustomThemeColors());
    }
    if (!stored) {
      localStorage.setItem('theme', initialTheme);
    }
    const initialCorners = readCorners();
    setCornersState(initialCorners);
    applyCorners(initialCorners);
    const initialSidebar = readPaneStyle('sidebar');
    setSidebarStyleState(initialSidebar);
    applyPaneStyle('sidebar', initialSidebar);
    const initialHeader = readPaneStyle('header');
    setHeaderStyleState(initialHeader);
    applyPaneStyle('header', initialHeader);
    const initialPlayer = readPaneStyle('player');
    setPlayerStyleState(initialPlayer);
    applyPaneStyle('player', initialPlayer);
    const initialGlass = readGlass();
    setGlassState(initialGlass);
    applyGlass(initialGlass);
    setTileNamesState(readTileNames());
    setMounted(true);
  }, []);

  const handleThemeChange = (newTheme: Theme) => {
    const root = window.document.documentElement;
    const effectiveTheme = getEffectiveTheme(newTheme);

    // Clear inline vars from a previous custom theme before switching
    if (theme === 'custom' && effectiveTheme !== 'custom') {
      clearCustomThemeVariables();
    }

    root.classList.remove(...THEMES);
    root.classList.add(effectiveTheme);
    root.style.colorScheme = getColorScheme(effectiveTheme);

    if (effectiveTheme === 'custom') {
      applyCustomThemeVariables(getCustomThemeColors());
    }

    localStorage.setItem('theme', newTheme);
    setTheme(newTheme);
  };

  const handleApplyCustomColors = (colors: CustomThemeColors) => {
    setCustomThemeColors(colors);
    if (theme === 'custom') {
      applyCustomThemeVariables(colors);
      document.documentElement.style.colorScheme = isLightColor(colors.background) ? 'light' : 'dark';
    }
  };

  const handleSidebarStyleChange = (next: PaneStyle) => {
    applyPaneStyle('sidebar', next);
    localStorage.setItem('sidebar', next);
    setSidebarStyleState(next);
  };

  const handleGlassChange = (next: number) => {
    applyGlass(next);
    localStorage.setItem(GLASS_STORAGE_KEY, String(next));
    setGlassState(next);
  };

  const handleHeaderStyleChange = (next: PaneStyle) => {
    applyPaneStyle('header', next);
    localStorage.setItem('header', next);
    setHeaderStyleState(next);
  };

  const handlePlayerStyleChange = (next: PaneStyle) => {
    applyPaneStyle('player', next);
    localStorage.setItem('player', next);
    setPlayerStyleState(next);
  };

  const handleCornersChange = (next: Corners) => {
    applyCorners(next);
    localStorage.setItem(CORNERS_STORAGE_KEY, next);
    setCornersState(next);
  };

  const handleTileNamesChange = (next: TileNames) => {
    localStorage.setItem(TILE_NAMES_STORAGE_KEY, next);
    setTileNamesState(next);
  };

  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    
    const handleChange = () => {
      if (theme === 'system') {
        const effectiveTheme = getSystemTheme();
        const root = window.document.documentElement;
        root.classList.remove(...THEMES);
        root.classList.add(effectiveTheme);
        root.style.colorScheme = getColorScheme(effectiveTheme);
      }
    };

    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, [theme]);

  // Prevent flash during SSR
  if (!mounted) {
    return null;
  }

  return (
    <ThemeContext.Provider value={{ theme, setTheme: handleThemeChange, applyCustomColors: handleApplyCustomColors, corners, setCorners: handleCornersChange, sidebarStyle, setSidebarStyle: handleSidebarStyleChange, headerStyle, setHeaderStyle: handleHeaderStyleChange, playerStyle, setPlayerStyle: handlePlayerStyleChange, glass, setGlass: handleGlassChange, tileNames, setTileNames: handleTileNamesChange }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (context === undefined) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
}

export { THEMES, isLightColor };
