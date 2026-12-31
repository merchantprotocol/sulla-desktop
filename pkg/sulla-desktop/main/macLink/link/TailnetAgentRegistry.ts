// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Agent } from 'node:http';
import type { Socket } from 'node:net';

/** Minimum outbound API used by the direct route; implementation belongs to pairing/Tailscale composition. */
export interface TailnetRouteProvider {
  status(): Promise<{ mode: 'system' | 'built-in' | 'off'; state: 'ok' | 'not-installed' | 'not-running' | 'logged-out'; selfLogin?: string }>;
  /** Optional HTTPS agent for APIs hosted through Tailscale Serve. */
  agentFor(url: string): Promise<Agent | undefined> | Agent | undefined;
  /** TCP to a tailnet peer; built-in mode must route through SullaTailscale, never the host socket. */
  dial(host: string, port: number, options?: { timeoutMs?: number }): Promise<Socket>;
  /** Owner identity for a tailnet address, when the provider can confirm it. */
  peers?(): Promise<Array<{ addresses: string[]; userLogin?: string; ownerStatus?: 'confirmed' | 'tagged' | 'unavailable' }>>;
}

/** Resolved for each dial so mode changes and provider replacement take effect immediately. */
export interface TailnetProviderRegistry {
  current(): TailnetRouteProvider | null | undefined;
  /** Optional registry notification for mode, status, and peer changes. */
  onChange?(listener: () => void): () => void;
}
