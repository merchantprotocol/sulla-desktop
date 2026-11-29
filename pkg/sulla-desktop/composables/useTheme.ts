// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ref, computed, onMounted, watch, type Ref } from 'vue';

import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import { startTypography } from '@pkg/composables/useTypography';
import { setPrimaryColorMode, startPrimaryColor } from '@pkg/composables/usePrimaryColor';
import { DEFAULT_THEME_ID } from '@pkg/config/theme';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

export type ThemeName = 'default-light' | 'default-dark' | 'ocean-light' | 'ocean-dark' | 'nord-light' | 'nord-dark' | 'protocol-dark' | 'protocol-light' | 'noir-dark' | 'noir-light' | 'studio-light';

export type ThemeScheme = 'default' | 'ocean' | 'nord' | 'protocol' | 'noir' | 'studio';

export interface ThemeOption {
  id:     ThemeName;
  scheme: ThemeScheme;
  mode:   'light' | 'dark';
  label:  string;
  isDark: boolean;
}

export interface ThemeGroup {
  scheme: ThemeScheme;
  label:  string;
  themes: ThemeOption[];
}

export const availableThemes: ThemeOption[] = [
  { id: 'default-light', scheme: 'default', mode: 'light', label: 'Default Light', isDark: false },
  { id: 'default-dark', scheme: 'default', mode: 'dark', label: 'Default Dark', isDark: true },
  { id: 'ocean-light', scheme: 'ocean', mode: 'light', label: 'Ocean Light', isDark: false },
  { id: 'ocean-dark', scheme: 'ocean', mode: 'dark', label: 'Ocean Dark', isDark: true },
  { id: 'nord-light', scheme: 'nord', mode: 'light', label: 'Nord Light', isDark: false },
  { id: 'nord-dark', scheme: 'nord', mode: 'dark', label: 'Nord Dark', isDark: true },
  { id: 'protocol-dark', scheme: 'protocol', mode: 'dark', label: 'Protocol Dark', isDark: true },
  { id: 'protocol-light', scheme: 'protocol', mode: 'light', label: 'Protocol Light', isDark: false },
  { id: 'noir-dark', scheme: 'noir', mode: 'dark', label: 'Noir Dark', isDark: true },
  { id: 'noir-light', scheme: 'noir', mode: 'light', label: 'Noir Light', isDark: false },
  { id: 'studio-light', scheme: 'studio', mode: 'light', label: 'Studio', isDark: false },
];

/** Keep the switch useful for single-mode schemes by falling back to Default. */
export function oppositeModeTheme(theme: string): ThemeName {
  const current = availableThemes.find(candidate => candidate.id === theme);
  if (!current) return 'default-light';
  const mode = current.mode === 'dark' ? 'light' : 'dark';
  return availableThemes.find(candidate => candidate.scheme === current.scheme && candidate.mode === mode)?.id
    ?? (mode === 'dark' ? 'default-dark' : 'default-light');
}

export const themeGroups: ThemeGroup[] = [
  { scheme: 'default', label: 'Default', themes: availableThemes.filter(t => t.scheme === 'default') },
  { scheme: 'ocean', label: 'Ocean', themes: availableThemes.filter(t => t.scheme === 'ocean') },
  { scheme: 'nord', label: 'Nord', themes: availableThemes.filter(t => t.scheme === 'nord') },
  { scheme: 'protocol', label: 'Protocol', themes: availableThemes.filter(t => t.scheme === 'protocol') },
  { scheme: 'noir', label: 'Noir', themes: availableThemes.filter(t => t.scheme === 'noir') },
  { scheme: 'studio', label: 'Studio', themes: availableThemes.filter(t => t.scheme === 'studio') },
];

/** Map legacy theme names to new IDs for backward compatibility. */
const legacyThemeMap: Readonly<Record<string, ThemeName>> = Object.freeze({
  light:    'default-light',
  dark:     'default-dark',
  ocean:    'ocean-dark',
  nord:     'nord-dark',
  protocol: 'protocol-dark',
});

const THEME_SETTING_KEY = 'theme';
const THEME_STORAGE_KEY = 'agentTheme';

/** Theme used when nothing has been saved yet (fresh installs). */
export const DEFAULT_THEME: ThemeName = DEFAULT_THEME_ID;

type ThemeSettings = Pick<typeof SullaSettingsModel, 'get' | 'set'>;

/**
 * Window-wide theme state. Every component that calls useTheme() shares the
 * one instance, so changing the theme anywhere updates the whole window.
 */
export class ThemeStore {
  private static instance: ThemeStore | null = null;
  private static readonly validThemeIds: ReadonlySet<string> = new Set<string>(availableThemes.map(t => t.id));

  /** The single store every component in this window shares. */
  static shared(): ThemeStore {
    if (!ThemeStore.instance) ThemeStore.instance = new ThemeStore(SullaSettingsModel);

    return ThemeStore.instance;
  }

  static isValidTheme(value: unknown): value is ThemeName {
    return typeof value === 'string' && ThemeStore.validThemeIds.has(value);
  }

  static migrateLegacyTheme(value: unknown): ThemeName | null {
    if (typeof value === 'string' && value in legacyThemeMap) {
      return legacyThemeMap[value];
    }

    return null;
  }

  readonly currentTheme: Ref<ThemeName> = ref<ThemeName>(DEFAULT_THEME);
  initialized = false;
  private listeningForThemeChanges = false;

  constructor(private readonly settings: ThemeSettings) {}

  applyThemeClass(theme: ThemeName): void {
    const root = document.documentElement;
    // Remove all theme classes
    availableThemes.forEach(t => root.classList.remove(`theme-${ t.id }`));
    root.classList.remove('theme-noir');
    // Add current theme class
    root.classList.add(`theme-${ theme }`);
    // Toggle Tailwind dark class for backward compatibility
    const themeInfo = availableThemes.find(t => t.id === theme);
    if (themeInfo?.scheme === 'noir') {
      root.classList.add('theme-noir');
    }
    if (themeInfo?.isDark) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }

  applyCachedTheme(): void {
    this.currentTheme.value = this.cachedTheme();
    this.applyThemeClass(this.currentTheme.value);
  }

  private cachedTheme(): ThemeName {
    try {
      const stored = localStorage.getItem(THEME_STORAGE_KEY);
      if (ThemeStore.isValidTheme(stored)) return stored;
      return ThemeStore.migrateLegacyTheme(stored) ?? DEFAULT_THEME;
    } catch {
      return DEFAULT_THEME;
    }
  }

  async loadThemeFromSettings(): Promise<ThemeName> {
    try {
      const saved = await this.settings.get(THEME_SETTING_KEY, null);
      if (ThemeStore.isValidTheme(saved)) {
        return saved;
      }
      const migrated = ThemeStore.migrateLegacyTheme(saved);
      if (migrated) {
        return migrated;
      }
    } catch {
      // SullaSettingsModel not ready yet — fall through to localStorage
    }

    return this.cachedTheme();
  }

  async persistTheme(theme: ThemeName): Promise<void> {
    // Always write localStorage for immediate cross-window sync
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Storage may be disabled in a sandboxed renderer; settings remains durable.
    }

    try {
      await this.settings.set(THEME_SETTING_KEY, theme, 'string');
    } catch {
      // Settings backend not ready — localStorage is sufficient for now
    }
  }

  /** Apply and persist a user-selected theme immediately, before settings IPC settles. */
  setTheme(theme: ThemeName): void {
    this.currentTheme.value = theme;
    this.applyThemeClass(theme);
    void this.persistTheme(theme);
  }

  /** Change only the mode while preserving the selected palette when paired. */
  toggleTheme(): void {
    this.setTheme(oppositeModeTheme(this.currentTheme.value));
  }

  /** Follow theme changes another window writes to localStorage. */
  listenForOtherWindows(): void {
    if (this.listeningForThemeChanges) return;
    this.listeningForThemeChanges = true;
    const receive = (value: unknown) => {
      const theme = ThemeStore.isValidTheme(value) ? value : ThemeStore.migrateLegacyTheme(value);
      if (!theme) return;
      this.currentTheme.value = theme;
      this.applyThemeClass(theme);
      // Receiving must not persist: that would rebroadcast the same change.
    };
    window.addEventListener('storage', (event) => {
      if (event.key === THEME_STORAGE_KEY) receive(event.newValue);
    });
    // Hosted tabs can have a different storage partition from the shell.
    ipcRenderer.on('sulla:theme-changed', (_event, theme) => receive(theme));
  }
}

export function useTheme() {
  const store = ThemeStore.shared();
  const { currentTheme } = store;

  const isDark = computed(() => {
    const themeInfo = availableThemes.find(t => t.id === currentTheme.value);
    return themeInfo?.isDark ?? false;
  });

  const currentScheme = computed<ThemeScheme>(() => {
    const themeInfo = availableThemes.find(t => t.id === currentTheme.value);
    return themeInfo?.scheme ?? 'default';
  });

  function setTheme(theme: ThemeName): void {
    store.setTheme(theme);
  }

  /** Switch scheme, preserving the current light/dark mode when possible. */
  function setScheme(scheme: ThemeScheme): void {
    const current = availableThemes.find(t => t.id === currentTheme.value);
    const preferredMode = current?.mode ?? 'dark';
    // Try to find the variant matching the current mode, fall back to any variant
    const match = availableThemes.find(t => t.scheme === scheme && t.mode === preferredMode) ??
      availableThemes.find(t => t.scheme === scheme);
    if (match) {
      setTheme(match.id);
    }
  }

  /** Toggle between light and dark mode within the current scheme. */
  function toggleTheme(): void {
    store.toggleTheme();
  }

  // Apply theme class to document.documentElement whenever theme changes
  watch(currentTheme, (theme) => {
    store.applyThemeClass(theme);
    setPrimaryColorMode(availableThemes.find(candidate => candidate.id === theme)?.isDark ? 'dark' : 'light');
  });

  onMounted(async() => {
    if (!store.initialized) {
      store.initialized = true;
      currentTheme.value = await store.loadThemeFromSettings();
    }
    // Apply on mount in case the watch didn't fire (value unchanged)
    store.applyThemeClass(currentTheme.value);
    // Each renderer applies its persisted primary override after the theme baseline.
    startPrimaryColor(availableThemes.find(candidate => candidate.id === currentTheme.value)?.isDark ? 'dark' : 'light');
    // Every window mounts useTheme, so per-section typography loads here too.
    startTypography();
  });

  // Listen for cross-window localStorage changes
  if (typeof window !== 'undefined') {
    store.listenForOtherWindows();
  }

  return {
    currentTheme,
    currentScheme,
    isDark,
    setTheme,
    setScheme,
    toggleTheme,
    availableThemes,
    themeGroups,
  };
}
