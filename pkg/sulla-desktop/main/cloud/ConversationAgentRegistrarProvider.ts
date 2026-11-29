// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationAgentRegistrar } from './ConversationAgentRegistrar';

/** Main-process-owned handoff for the one registrar shared by tools and listeners. */
export class ConversationAgentRegistrarProvider {
  private registrar: ConversationAgentRegistrar | null = null;

  set(registrar: ConversationAgentRegistrar): void {
    if (this.registrar && this.registrar !== registrar) {
      throw new Error('The shared ConversationAgentRegistrar is already configured; reuse that instance across sign-ins.');
    }
    this.registrar = registrar;
  }

  get(): ConversationAgentRegistrar {
    if (!this.registrar) throw new Error('The shared ConversationAgentRegistrar has not been configured by the main process.');
    return this.registrar;
  }
}

/** The main process sets this accessor after constructing its shared registrar. */
export const conversationAgentRegistrarProvider = new ConversationAgentRegistrarProvider();
