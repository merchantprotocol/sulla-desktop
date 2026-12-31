// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type ExtensionUISlot = 'sidebar_entry' | 'settings_tab' | 'chat_card' | 'integration_panel';
export const EXTENSION_UI_SLOTS: readonly ExtensionUISlot[] = Object.freeze(['sidebar_entry', 'settings_tab', 'chat_card', 'integration_panel']);
/**
 * One declarative UI entry from a function manifest's `ui:` list.
 * `integration_panel` entries also name the integration whose detail page shows the tab
 * (`integration`), and their `component` is a self-contained HTML file inside the function folder
 * that the renderer shows in a sandboxed, network-less frame.
 */
export interface ExtensionUIContribution { extensionId: string; slot: ExtensionUISlot; id: string; label: string; icon?: string; component: string; order?: number; integration?: string }
export class ExtensionUIRegistry {
  private readonly contributions = new Map<string, ExtensionUIContribution>();
  register(item: ExtensionUIContribution): () => void {
    const key = `${ item.extensionId }:${ item.slot }:${ item.id }`;
    this.contributions.set(key, Object.freeze({ ...item }));
    return () => this.contributions.delete(key);
  }
  clear(): void { this.contributions.clear() }
  list(slot?: ExtensionUISlot): readonly ExtensionUIContribution[] {
    return [...this.contributions.values()].filter(item => !slot || item.slot === slot).sort((a, b) => (a.order ?? 10) - (b.order ?? 10));
  }
}
export const extensionUI = new ExtensionUIRegistry();
