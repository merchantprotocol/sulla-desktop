// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginThemeTokens } from '@pkg/shared/plugins/PluginBridgeProtocol';

/** Light/dark mode as main sees it (Electron nativeTheme in production). */
export interface PluginThemeModeSource {
  isDark(): boolean;
  onChange(listener: () => void): () => void;
}

/**
 * `theme.tokens`: a fixed allowlist of CSS variable names with the default theme's values
 * (assets/styles/themes/default-{light,dark}.css). Plugins get values, never the host's CSS.
 */
export class PluginThemeTokenProvider {
  private static readonly LIGHT: Readonly<Record<string, string>> = Object.freeze({
    '--bg-page':              '#ffffff',
    '--bg-surface':           '#f8fafc',
    '--bg-surface-alt':       '#f1f5f9',
    '--bg-surface-hover':     '#e2e8f0',
    '--bg-input':             '#ffffff',
    '--text-primary':         '#0d0d0d',
    '--text-secondary':       '#64748b',
    '--text-muted':           '#94a3b8',
    '--text-on-accent':       '#ffffff',
    '--text-success':         '#16a34a',
    '--text-error':           '#dc2626',
    '--text-warning':         '#d97706',
    '--text-info':            '#0284c7',
    '--border-default':       '#e2e8f0',
    '--border-strong':        '#cbd5e1',
    '--border-subtle':        '#f1f5f9',
    '--accent-primary':       '#0ea5e9',
    '--accent-primary-hover': '#0284c7',
    '--status-success':       '#22c55e',
    '--status-warning':       '#f59e0b',
    '--status-error':         '#ef4444',
  });

  private static readonly DARK: Readonly<Record<string, string>> = Object.freeze({
    '--bg-page':              '#0f172a',
    '--bg-surface':           '#1e293b',
    '--bg-surface-alt':       '#334155',
    '--bg-surface-hover':     '#475569',
    '--bg-input':             '#243447',
    '--text-primary':         '#ffffff',
    '--text-secondary':       '#94a3b8',
    '--text-muted':           '#cbd5e1',
    '--text-on-accent':       '#ffffff',
    '--text-success':         '#4ade80',
    '--text-error':           '#f87171',
    '--text-warning':         '#fbbf24',
    '--text-info':            '#38bdf8',
    '--border-default':       'rgba(255, 255, 255, 0.1)',
    '--border-strong':        '#4b5563',
    '--border-subtle':        '#334155',
    '--accent-primary':       '#38bdf8',
    '--accent-primary-hover': '#0ea5e9',
    '--status-success':       '#4ade80',
    '--status-warning':       '#fbbf24',
    '--status-error':         '#f87171',
  });

  constructor(private readonly mode: PluginThemeModeSource) {}

  tokens(): PluginThemeTokens {
    const dark = this.mode.isDark();
    return { mode: dark ? 'dark' : 'light', tokens: { ...(dark ? PluginThemeTokenProvider.DARK : PluginThemeTokenProvider.LIGHT) } };
  }

  onChange(listener: () => void): () => void {
    return this.mode.onChange(listener);
  }
}
