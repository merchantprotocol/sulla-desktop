// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginBridgeErrorCode, PluginBridgeTopic } from '@pkg/shared/plugins/PluginBridgeProtocol';
import type { PluginSlot } from '@pkg/shared/plugins/PluginManifest';

/**
 * One bridge request as main resolved it. `pluginId`, `viewId`, `slot` and
 * `threadId` come from the main-side view binding (the guest's session and the
 * trusted host's bind call), never from the plugin. Only `method` and `params`
 * are plugin-supplied, and both are untrusted. `bridge.subscribe` and
 * `bridge.unsubscribe` are answered by PluginViewRegistry and never reach `handle`.
 */
export interface PluginBridgeCall {
  readonly pluginId: string;
  readonly viewId:   string;
  readonly slot:     PluginSlot;
  readonly threadId: string;
  readonly method:   string;
  readonly params:   Readonly<Record<string, unknown>>;
}

/**
 * Answers bridge requests (permission checks, data, navigation, storage).
 * Implemented by PluginBridgeController (sub-PR 3). Throw PluginBridgeFailure
 * to return a protocol error; any other throw is reported as `unavailable`.
 */
export interface PluginBridgeHandler {
  handle(call: PluginBridgeCall): Promise<unknown> | unknown;
  /**
   * Whether this view's plugin may receive `topic` right now (contract
   * Amendment 1). Asked when the guest sends `bridge.subscribe` (false =>
   * `permission_denied`) and again before every push, so a revoke stops
   * delivery even before `PluginViewRegistry.revokeTopic` runs.
   * `theme` and `host.thread` need no grant.
   */
  isTopicGranted(view: PluginBridgeView, topic: PluginBridgeTopic): boolean;
}

/** The main-side identity of a bound view. */
export type PluginBridgeView = Pick<PluginBridgeCall, 'pluginId' | 'viewId' | 'slot' | 'threadId'>;

/** A protocol-level error to send back to the guest as `{ ok: false, error: { code, message } }`. */
export class PluginBridgeFailure extends Error {
  constructor(readonly code: PluginBridgeErrorCode, message: string) {
    super(message);
    this.name = 'PluginBridgeFailure';
  }
}
