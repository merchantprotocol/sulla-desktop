// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Where an inbound cross-Desktop message for one local agent is delivered on this Desktop. */
export interface LocalA2aInboxRoute {
  /** AgentInbox / websocket channel the chat UI listens on. */
  channel: string;
  /** Agent id the receiving graph is built for. */
  graphAgentId: string;
}

export interface RegistrableLocalAgent {
  localAgentId: string;
  displayName: string;
}

/**
 * One mapping between the runtime ids a chat runs under and the id this Desktop registers with
 * Cloud for agent messaging (AGENT-DMS-CONTRACT, 2026-11-30 5:28 PM). The built-in Sulla runs its
 * default chat as graph/channel `sulla-desktop` and is routed as `sulla`; both are one registrable
 * agent, `sulla`. Every other agent keeps its own id. Inbound messages for `sulla` land in the
 * default Sulla chat (channel and graph `sulla-desktop`).
 */
export class LocalA2aAgentIdentity {
  static readonly SULLA_AGENT_ID = 'sulla';
  static readonly SULLA_DEFAULT_CHAT_ID = 'sulla-desktop';
  static readonly SULLA_DISPLAY_NAME = 'Sulla';

  /** Runtime/graph id → the local agent id used for Cloud registration. */
  registrableId(runtimeAgentId: string): string {
    const id = runtimeAgentId.trim();
    return this.isBuiltInSulla(id) ? LocalA2aAgentIdentity.SULLA_AGENT_ID : id;
  }

  isBuiltInSulla(agentId: string): boolean {
    const id = agentId.trim();
    return id === LocalA2aAgentIdentity.SULLA_AGENT_ID || id === LocalA2aAgentIdentity.SULLA_DEFAULT_CHAT_ID;
  }

  /** True when two runtime or registrable ids are the same registrable agent. */
  sameAgent(left: string, right: string): boolean {
    const normalizedLeft = this.registrableId(left);
    return !!normalizedLeft && normalizedLeft === this.registrableId(right);
  }

  /** Registered local agent id → the chat channel and graph that receive its inbound messages. */
  inboxRoute(localAgentId: string): LocalA2aInboxRoute {
    const id = localAgentId.trim();
    if (this.isBuiltInSulla(id)) {
      return { channel: LocalA2aAgentIdentity.SULLA_DEFAULT_CHAT_ID, graphAgentId: LocalA2aAgentIdentity.SULLA_DEFAULT_CHAT_ID };
    }
    return { channel: id, graphAgentId: id };
  }

  /** The built-in Sulla is always registrable, even when no `sulla` agent definition exists. */
  builtInSulla(): RegistrableLocalAgent {
    return { localAgentId: LocalA2aAgentIdentity.SULLA_AGENT_ID, displayName: LocalA2aAgentIdentity.SULLA_DISPLAY_NAME };
  }
}
