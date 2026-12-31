// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Agent } from 'node:http';

/** Minimum outbound API used by the direct route; implementation belongs to pairing/Tailscale composition. */
export interface TailnetRouteProvider {
  status(): Promise<{ state: 'ok' | 'not-installed' | 'not-running' | 'logged-out' }>;
  /** `undefined` means system Tailscale uses ordinary OS routing; built-in mode returns its proxy agent. */
  agentFor(url: string): Agent | undefined;
}

/** Resolved for each dial so mode changes and provider replacement take effect immediately. */
export interface TailnetProviderRegistry {
  current(): TailnetRouteProvider | undefined;
  /** Optional registry notification for mode, status, and peer changes. */
  onChange?(listener: () => void): () => void;
}
