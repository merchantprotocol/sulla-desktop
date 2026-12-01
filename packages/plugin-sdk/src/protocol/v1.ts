// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Sulla plugin protocol v1: the standalone copy shipped to third parties.
 *
 * Names and shapes mirror the binding platform contract (sulla-plugin/v1).
 * Desktop keeps its own copy in pkg/sulla-desktop/shared/plugins/; the two
 * must stay identical. Change both or neither.
 */

export const PLUGIN_API_VERSION = 'sulla-plugin/v1' as const;
export const PLUGIN_BRIDGE_PROTOCOL_VERSION = 1;
/** Host plugin API version; manifests declare a `sullaApi` range that must include it. */
export const PLUGIN_HOST_API_VERSION = '1.0.0';
export const PLUGIN_MANIFEST_FILE = 'sulla-plugin.json' as const;

// ── Manifest ────────────────────────────────────────────────────────────

export const PLUGIN_PERMISSIONS = [
  'chat.agents.read',
  'chat.results.read',
  'chat.decisions.read',
  'chat.files.read',
  'chat.artifacts.read',
  'chat.navigate',
  'storage',
  'network',
] as const;

export type PluginPermission = typeof PLUGIN_PERMISSIONS[number];

export const PLUGIN_SLOTS = [
  'chat_header_action',
  'chat_side_panel',
  'settings_page',
  'sidebar_entry',
] as const;

export type PluginSlot = typeof PLUGIN_SLOTS[number];

export interface PluginAuthor {
  name: string;
  url?: string;
}

export interface PluginChatHeaderAction {
  title: string;
  icon?: string;
  /** The slot that opens when the button is clicked. v1 allows only chat_side_panel. */
  opens: 'chat_side_panel';
}

export interface PluginChatSidePanel {
  title:         string;
  entry:         string;
  defaultWidth?: number;
}

export interface PluginSettingsPage {
  title: string;
  entry: string;
}

export interface PluginSidebarEntry {
  title: string;
  icon?: string;
  entry: string;
}

export interface PluginContributions {
  chat_header_action?: PluginChatHeaderAction;
  chat_side_panel?:    PluginChatSidePanel;
  settings_page?:      PluginSettingsPage;
  sidebar_entry?:      PluginSidebarEntry;
}

export interface PluginNetwork {
  /** `https` origins only. A non-empty list requires the `network` permission. */
  origins: string[];
}

export interface PluginManifest {
  apiVersion:    typeof PLUGIN_API_VERSION;
  id:            string;
  name:          string;
  version:       string;
  author:        PluginAuthor;
  description?:  string;
  icon?:         string;
  sullaApi:      string;
  permissions:   PluginPermission[];
  network:       PluginNetwork;
  contributions: PluginContributions;
}

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9.-]{2,63}$/;
/** Max unzipped package size. */
export const PLUGIN_PACKAGE_MAX_BYTES = 20 * 1024 * 1024;
/** Max number of files in a package. */
export const PLUGIN_PACKAGE_MAX_FILES = 2_000;
/** Slots that render a page and so must name an entry HTML file. */
export const PLUGIN_VIEW_SLOTS = ['chat_side_panel', 'settings_page', 'sidebar_entry'] as const;
export type PluginViewSlot = typeof PLUGIN_VIEW_SLOTS[number];
/** Capabilities every plugin has without a grant. They are never declared in a manifest. */
export const PLUGIN_UNGATED_CAPABILITIES = ['theme.read', 'host.info'] as const;
/** Plugin-local key/value storage cap for the `storage` permission. */
export const PLUGIN_STORAGE_MAX_BYTES = 1024 * 1024;

// ── Bridge: wire channels ───────────────────────────────────────────────

export const PLUGIN_BRIDGE_CHANNELS = {
  request:  'plugin-bridge:request',
  response: 'plugin-bridge:response',
  event:    'plugin-bridge:event',
} as const;

export interface PluginBridgeRequest {
  id:      string;
  method:  string;
  params?: Record<string, unknown>;
}

export interface PluginBridgeError {
  code:    PluginBridgeErrorCode;
  message: string;
}

export type PluginBridgeResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: PluginBridgeError };

/** Sent only for topics the view subscribed to (bridge.subscribe) and is still granted. */
export type PluginBridgeEvent =
  | { topic: PluginBridgeTopic; data: unknown }
  | { topic: typeof PLUGIN_BRIDGE_REVOKED_TOPIC; data: { topic: PluginBridgeTopic } };

// ── Bridge: guest API (window.sullaPlugin) ──────────────────────────────

export interface SullaPluginBridge {
  request(method: string, params?: object): Promise<any>;
  subscribe(topic: string, cb: (data: any) => void): () => void;
}

// ── Errors ──────────────────────────────────────────────────────────────

export const PLUGIN_BRIDGE_ERROR_CODES = [
  'permission_denied',
  'invalid_params',
  'not_found',
  'rate_limited',
  'unavailable',
  'unknown_method',
] as const;

export type PluginBridgeErrorCode = typeof PLUGIN_BRIDGE_ERROR_CODES[number];

// ── Data shapes (no thread ids, no file system paths, no tokens) ───────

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

// ── Methods and topics ─────────────────────────────────────────────────

/** Every v1 method: its params, its result, and the grant it needs (null = none). */
export interface PluginMethodMap extends Record<PluginBridgeMethod, { params: unknown; result: unknown }> {
  'host.info':           { params: undefined; result: PluginHostInfo };
  'theme.tokens':        { params: undefined; result: PluginThemeTokens };
  'chat.agents.list':    { params: undefined; result: AgentRow[] };
  'chat.results.list':   { params: undefined; result: ResultItem[] };
  'chat.decisions.list': { params: undefined; result: DecisionsList };
  'chat.files.list':     { params: undefined; result: FileItem[] };
  'chat.artifacts.list': { params: undefined; result: ArtifactItem[] };
  'navigate.toMessage':  { params: { messageId: string }; result: unknown };
  'navigate.toDecision': { params: { decisionId: string }; result: unknown };
  'navigate.toArtifact': { params: { artifactId: string }; result: unknown };
  'navigate.toFile':     { params: { fileId: string }; result: unknown };
  'storage.get':         { params: { key: string }; result: unknown };
  'storage.set':         { params: { key: string; value: unknown }; result: unknown };
  'bridge.subscribe':    { params: { topic: PluginBridgeTopic }; result: unknown };
  'bridge.unsubscribe':  { params: { topic: PluginBridgeTopic }; result: unknown };
}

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

export const PLUGIN_METHOD_PERMISSIONS: Readonly<Record<PluginBridgeMethod, PluginPermission | null>> = Object.freeze({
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
  // Subscribing checks the topic's own permission (PLUGIN_TOPIC_PERMISSIONS) in main.
  'bridge.subscribe':    null,
  'bridge.unsubscribe':  null,
});

export interface PluginTopicMap extends Record<PluginBridgeTopic, unknown> {
  'chat.agents':    AgentRow[];
  'chat.results':   ResultItem[];
  'chat.decisions': DecisionsList;
  'chat.files':     FileItem[];
  'chat.artifacts': ArtifactItem[];
  'theme':          PluginThemeTokens;
  'host.thread':    PluginHostThreadEvent;
}

export const PLUGIN_BRIDGE_TOPICS = ['chat.agents', 'chat.results', 'chat.decisions', 'chat.files', 'chat.artifacts', 'theme', 'host.thread'] as const;
export type PluginBridgeTopic = typeof PLUGIN_BRIDGE_TOPICS[number];

export const PLUGIN_TOPIC_PERMISSIONS: Readonly<Record<PluginBridgeTopic, PluginPermission | null>> = Object.freeze({
  'chat.agents':    'chat.agents.read',
  'chat.results':   'chat.results.read',
  'chat.decisions': 'chat.decisions.read',
  'chat.files':     'chat.files.read',
  'chat.artifacts': 'chat.artifacts.read',
  'theme':          null,
  'host.thread':    null,
});

/** Host-enforced bridge limits (documented so plugins can stay under them). */
// ── Subscriptions (contract amendment 1) ────────────────────────────────
// Subscribing is explicit: the guest sends `bridge.subscribe` {topic} on
// `plugin-bridge:request` for a topic's first listener and `bridge.unsubscribe`
// {topic} when its last listener leaves. Main checks the topic's permission at
// subscribe time and pushes events only for subscribed, still-granted topics.
// Revoking a permission drops those subscriptions and pushes
// `{topic: 'bridge.revoked', data: {topic}}`.

export const PLUGIN_BRIDGE_CONTROL_METHODS = {
  subscribe:   'bridge.subscribe',
  unsubscribe: 'bridge.unsubscribe',
} as const;

export const PLUGIN_BRIDGE_REVOKED_TOPIC = 'bridge.revoked' as const;

export interface PluginBridgeRevokedEvent {
  topic: PluginBridgeTopic;
}

export const PLUGIN_BRIDGE_LIMITS = {
  requestsPerSecond:   50,
  burst:               100,
  floodRequests:       500,
  floodWindowMs:       5_000,
  unresponsiveMs:      5_000,
} as const;
