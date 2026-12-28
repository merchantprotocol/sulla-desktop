// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  DESKTOP_TAB_COMMANDS,
  DesktopTabDescriptorClassifier,
  type DesktopTabActionReply,
  type DesktopTabDescriptor,
  type DesktopTabListReply,
} from '@pkg/shared/DesktopTabCommands';

export interface AgentDesktopTabResponderPorts {
  tabs(): readonly DesktopTabDescriptor[];
  /** The tab the human is looking at in this window, or null off the tab routes. */
  activeTabId(): string | null;
  /** Route to the tab. Resolves true once it is the active tab. */
  focus(tabId: string): Promise<boolean>;
  /** Close through the normal close guards. Resolves false when a guard kept it open. */
  close(tabId: string): Promise<boolean>;
  reply(requestId: string, result: DesktopTabListReply | DesktopTabActionReply): void;
}

/**
 * Renderer half of the desktop tab tools. Answers list/focus/close requests
 * from main. Access rules (who may focus or close what) live in main; this
 * class only reflects the tab strip and performs the action main approved.
 */
export class AgentDesktopTabCommandResponder {
  private readonly commands = new Set<string>(Object.values(DESKTOP_TAB_COMMANDS));

  constructor(
    private readonly ports: AgentDesktopTabResponderPorts,
    private readonly classifier = new DesktopTabDescriptorClassifier(),
  ) {}

  handles(command: unknown): boolean {
    return typeof command === 'string' && this.commands.has(command);
  }

  async handle(args: { command?: unknown; requestId?: unknown; tabId?: unknown }): Promise<void> {
    const requestId = typeof args.requestId === 'string' ? args.requestId : '';
    if (!requestId) return;
    try {
      this.ports.reply(requestId, await this.run(String(args.command), typeof args.tabId === 'string' ? args.tabId : ''));
    } catch (error) {
      this.ports.reply(requestId, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async run(command: string, tabId: string): Promise<DesktopTabListReply | DesktopTabActionReply> {
    if (command === DESKTOP_TAB_COMMANDS.list) {
      const activeTabId = this.ports.activeTabId();
      return { activeTabId, tabs: this.ports.tabs().map(tab => this.classifier.snapshot(tab, activeTabId)) };
    }
    if (!this.ports.tabs().some(tab => tab.id === tabId)) return { ok: false, error: `Tab ${ tabId || '(none)' } is not open.` };
    if (command === DESKTOP_TAB_COMMANDS.focus) {
      return await this.ports.focus(tabId) ? { ok: true } : { ok: false, error: 'The tab could not be brought to the front.' };
    }
    return await this.ports.close(tabId) ? { ok: true } : { ok: false, error: 'The tab stayed open (it may have unsaved work).' };
  }
}
