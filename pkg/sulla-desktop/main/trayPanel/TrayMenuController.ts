// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export type TrayMenuAction =
  | { type: 'open-sulla' }
  | { type: 'secretary' }
  | { type: 'capture-studio' }
  | { type: 'bookmarks' }
  | { type: 'section'; mode: string; section?: string; studioSection?: string };

export interface TrayMenuControllerDependencies {
  showMainWindow(): void;
  sendAgentCommand(command: Record<string, unknown>): Promise<void>;
  closePanel(): void;
}

/** Routes tray actions once while a section is being opened, including during window startup. */
export class TrayMenuController {
  private readonly inFlight = new Set<string>();
  private readonly lastOpenedAt = new Map<string, number>();

  constructor(
    private readonly dependencies: TrayMenuControllerDependencies,
    private readonly now: () => number = Date.now,
    private readonly debounceMs = 750,
  ) {}

  async open(action: TrayMenuAction): Promise<boolean> {
    const key = this.keyFor(action);
    const lastOpened = this.lastOpenedAt.get(key);
    if (this.inFlight.has(key) || (lastOpened !== undefined && this.now() - lastOpened < this.debounceMs)) return false;

    this.inFlight.add(key);
    try {
      if (action.type === 'open-sulla') {
        this.dependencies.showMainWindow();
      } else if (action.type === 'capture-studio') {
        await this.dependencies.sendAgentCommand({ command: 'open-tab', mode: 'capture-studio' });
      } else if (action.type === 'bookmarks') {
        await this.dependencies.sendAgentCommand({ command: 'open-bookmarks' });
      } else if (action.type === 'secretary') {
        await this.dependencies.sendAgentCommand({ command: 'new-secretary-tab' });
      } else if (action.mode === 'capture-studio') {
        await this.dependencies.sendAgentCommand({ command: 'open-tab', mode: 'capture-studio' });
      } else {
        await this.dependencies.sendAgentCommand({
          command: 'open-tab',
          mode: action.mode,
          reuseExisting: true,
          ...(action.section ? { section: action.section } : {}),
          ...(action.studioSection ? { studioSection: action.studioSection } : {}),
        });
      }
      this.lastOpenedAt.set(key, this.now());
      this.dependencies.closePanel();
      return true;
    } finally {
      this.inFlight.delete(key);
    }
  }

  private keyFor(action: TrayMenuAction): string {
    if (action.type === 'section') return `section:${ action.mode }:${ action.section ?? '' }:${ action.studioSection ?? '' }`;
    return action.type;
  }
}
