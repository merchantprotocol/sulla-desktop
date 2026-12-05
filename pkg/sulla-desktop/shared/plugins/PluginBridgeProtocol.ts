// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginPermission } from './PluginPermissions';
import type { PluginSlot } from './PluginManifest';

/**
 * Bridge protocol v1 between a plugin guest (`window.sullaPlugin`) and main.
 * Shapes carry no thread ids, file system paths or tokens.
 */
export const PLUGIN_BRIDGE_PROTOCOL_VERSION = 1;
/** Host plugin API version; manifests declare a `sullaApi` range that must include it. */
export const PLUGIN_HOST_API_VERSION = '1.0.0';

export const PLUGIN_BRIDGE_CHANNELS = {
  request:  'plugin-bridge:request',
  response: 'plugin-bridge:response',
  event:    'plugin-bridge:event',
} as const;

export const PLUGIN_BRIDGE_METHODS = [
  'host.info',
  'theme.tokens',
  'chat.agents.list',
  'chat.results.list',
  'chat.decisions.list',
  'chat.files.list',
  'chat.artifacts.list',
  'navigate.toMessage',
  'navigate.toDecision',
  'navigate.toArtifact',
  'navigate.toFile',
  'storage.get',
  'storage.set',
  'bridge.subscribe',
  'bridge.unsubscribe',
] as const;
export type PluginBridgeMethod = typeof PLUGIN_BRIDGE_METHODS[number];

/**
 * Permission each method needs; `null` means no grant is needed. `bridge.subscribe` is checked
 * against the requested topic's permission instead (PLUGIN_TOPIC_PERMISSIONS), per Amendment 1.
 */
export const PLUGIN_METHOD_PERMISSIONS: Readonly<Record<PluginBridgeMethod, PluginPermission | null>> = {
  'host.info':           null,
  'theme.tokens':        null,
  'chat.agents.list':    'chat.agents.read',
  'chat.results.list':   'chat.results.read',
  'chat.decisions.list': 'chat.decisions.read',
  'chat.files.list':     'chat.files.read',
  'chat.artifacts.list': 'chat.artifacts.read',
  'navigate.toMessage':  'chat.navigate',
  'navigate.toDecision': 'chat.navigate',
  'navigate.toArtifact': 'chat.navigate',
  'navigate.toFile':     'chat.navigate',
  'storage.get':         'storage',
  'storage.set':         'storage',
  'bridge.subscribe':    null,
  'bridge.unsubscribe':  null,
};

export const PLUGIN_BRIDGE_TOPICS = ['chat.agents', 'chat.results', 'chat.decisions', 'chat.files', 'chat.artifacts', 'theme', 'host.thread'] as const;
export type PluginBridgeTopic = typeof PLUGIN_BRIDGE_TOPICS[number];

/** Topics use the same permission as the matching list method. */
export const PLUGIN_TOPIC_PERMISSIONS: Readonly<Record<PluginBridgeTopic, PluginPermission | null>> = {
  'chat.agents':    'chat.agents.read',
  'chat.results':   'chat.results.read',
  'chat.decisions': 'chat.decisions.read',
  'chat.files':     'chat.files.read',
  'chat.artifacts': 'chat.artifacts.read',
  theme:            null,
  'host.thread':    null,
};

export const PLUGIN_BRIDGE_ERROR_CODES = ['permission_denied', 'invalid_params', 'not_found', 'rate_limited', 'unavailable', 'unknown_method'] as const;
export type PluginBridgeErrorCode = typeof PLUGIN_BRIDGE_ERROR_CODES[number];

export const PLUGIN_BRIDGE_LIMITS = {
  requestsPerSecond: 50,
  burst:             100,
  floodRequests:     500,
  floodWindowMs:     5_000,
  unresponsiveMs:    5_000,
} as const;

export interface PluginBridgeError {
  code:    PluginBridgeErrorCode;
  message: string;
}

export interface PluginBridgeRequest {
  id:      string;
  method:  string;
  params?: Record<string, unknown>;
}

export type PluginBridgeResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: PluginBridgeError };

/** Pushed when a revoke drops a view's subscription; data is {topic}. */
export const PLUGIN_BRIDGE_REVOKED_TOPIC = 'bridge.revoked';

/** Sent only for topics the view subscribed to (bridge.subscribe) and is still granted. */
export type PluginBridgeEvent =
  | { topic: PluginBridgeTopic; data: unknown }
  | { topic: typeof PLUGIN_BRIDGE_REVOKED_TOPIC; data: { topic: PluginBridgeTopic } };

export type PluginAgentStatus = 'running' | 'parked' | 'done' | 'failed' | 'blocked' | 'stopped';

export interface AgentRow {
  id:           string;
  label:        string;
  agent:        string;
  status:       PluginAgentStatus;
  lastCheckin?: { summary: string; at: string };
  blockers?:    string[];
  messageId?:   string;
}

export interface ResultItem {
  id:         string;
  title:      string;
  summary?:   string;
  status?:    string;
  at:         string;
  messageId?: string;
}

export interface DecisionItem {
  id:         string;
  title:      string;
  kind:       'question' | 'approval';
  status:     'open' | 'answered' | 'dismissed' | 'expired';
  createdAt:  string;
  messageId?: string;
}

export interface DecisionsList {
  open:  number;
  items: DecisionItem[];
}

export interface FileItem {
  id:         string;
  name:       string;
  kind:       string;
  size?:      number;
  updatedAt?: string;
}

export interface ArtifactItem {
  id:         string;
  title:      string;
  kind:       string;
  updatedAt?: string;
}

export interface PluginHostInfo {
  protocol:    typeof PLUGIN_BRIDGE_PROTOCOL_VERSION;
  sdkRange:    string;
  pluginId:    string;
  version:     string;
  slot:        PluginSlot;
  permissions: PluginPermission[];
}

export interface PluginThemeTokens {
  mode:   'light' | 'dark';
  tokens: Record<string, string>;
}

export interface PluginHostThreadEvent { changed: true }

/** Params per method (guest-supplied; validated in main). */
export interface PluginBridgeParams {
  'navigate.toMessage':  { messageId: string };
  'navigate.toDecision': { decisionId: string };
  'navigate.toArtifact': { artifactId: string };
  'navigate.toFile':     { fileId: string };
  'storage.get':         { key: string };
  'storage.set':         { key: string; value: unknown };
  'bridge.subscribe':    { topic: PluginBridgeTopic };
  'bridge.unsubscribe':  { topic: PluginBridgeTopic };
}
