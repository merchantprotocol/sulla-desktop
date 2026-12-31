// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Agent } from 'node:http';

/** Minimum outbound API used by the direct route; implementation belongs to pairing/Tailscale composition. */
export interface TailnetRouteProvider {
  status(): Promise<{ mode: 'system' | 'built-in' | 'off'; state: 'ok' | 'not-installed' | 'not-running' | 'logged-out' }>;
  /** System mode uses the host route; built-in userspace mode must provide its proxy agent. */
  agentFor(url: string): Promise<Agent | undefined> | Agent | undefined;
}

/** Resolved for each dial so mode changes and provider replacement take effect immediately. */
export interface TailnetProviderRegistry {
  current(): TailnetRouteProvider | null | undefined;
  /** Optional registry notification for mode, status, and peer changes. */
  onChange?(listener: () => void): () => void;
}
