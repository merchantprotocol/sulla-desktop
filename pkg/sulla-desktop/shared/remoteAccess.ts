// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type TailscaleIssueCode =
  | 'not_installed'
  | 'not_enabled'
  | 'daemon_stopped'
  | 'needs_login'
  | 'missing_dns_name'
  | 'https_certs_disabled'
  | 'serve_port_conflict'
  | 'serve_not_active'
  | 'serve_enable_failed'
  | 'reachability_failed';

export interface TailscalePreflightIssue {
  code:         TailscaleIssueCode;
  severity:     'error' | 'warning';
  title:        string;
  detail:       string;
  actionLabel?: string;
  actionUrl?:   string;
}

export interface TailscaleStatusSnapshot {
  installed:          boolean;
  binaryPath:         string | null;
  /** Which local Tailscale CLI supplied this snapshot, when one is available. */
  source?:            'built-in' | 'system' | null;
  backendState:       string;
  connected:          boolean;
  dnsName:            string | null;
  tailnetName:        string | null;
  tailscaleIp:        string | null;
  tailscaleUserLogin: string | null;
  authUrl:            string | null;
  httpsCertsEnabled:  boolean;
  serveActive:        boolean;
  servePort:          number;
  serveTarget:        string | null;
  serveConflict:      string | null;
  serveUrl:           string | null;
  reachabilityOk:     boolean;
  reachabilityError:  string | null;
  /** Unknown means no probe result was available, such as when the built-in proxy agent is unavailable. */
  reachabilityStatus?: 'unknown' | 'ok' | 'failed';
  checkedAt:          string;
  issues:             TailscalePreflightIssue[];
}

export interface RemoteAccessConfig {
  enabled:               boolean;
  httpsPort:             number;
  localPort:             number;
  /** Dedicated Mac-to-Mac HTTP listener; optional for compatibility with older callers/config snapshots. */
  macLinkPort?:          number;
  requireTailscaleLogin: boolean;
  allowedLogins:         string[];
  defaultAgentId:        string;
}

export interface PairedDeviceSummary {
  sessionId:      string;
  deviceName:     string;
  tailscaleLogin: string | null;
  createdAt:      string;
  lastSeenAt:     string;
}

export interface RemoteAccessStatus {
  config:         RemoteAccessConfig;
  serverRunning:  boolean;
  localUrl:       string | null;
  tailscale:      TailscaleStatusSnapshot;
  /** Set only while an explicit, unexpired 'Pair a device' session is showing. */
  pairingToken:   string | null;
  pairingUrl:     string | null;
  pairingQrSvg:   string | null;
  pairingExpiresAt: string | null;
  sessions:       PairedDeviceSummary[];
  openChatTabs:   number;
  connectedClients: number;
  lastError:      string | null;
}

export type RemoteThreadActivityState = 'needs_you' | 'stalled' | 'working' | 'quiet' | 'waiting' | 'idle';

export interface RemoteChatTabSummary {
  tabId:           string;
  title:           string;
  backendThreadId: string;
  chatThreadId:    string;
  active:          boolean;
  pinned:          boolean;
  agentId:         string;
  running:         boolean;
  activityState?:  RemoteThreadActivityState;
  activityLabel?:  string;
  statusDetail?:   string;
  pendingDecisionCount?: number;
  lastAccessedAt:  number;
}

export interface RemoteChatTabsSnapshot {
  windowKey:   string;
  activeTabId: string | null;
  tabs:        RemoteChatTabSummary[];
  updatedAt:   number;
}

export type RemoteTabCommand =
  | { commandId: string; action: 'focus'; tabId: string }
  | { commandId: string; action: 'close'; tabId: string }
  | { commandId: string; action: 'rename'; tabId: string; title: string }
  | { commandId: string; action: 'open-chat'; threadId: string; title?: string; agentId?: string };

export interface RemoteTabCommandResult {
  commandId: string;
  ok:        boolean;
  tabId?:    string;
  threadId?: string;
  error?:    string;
}

export interface RemoteChatMessage {
  id:                string;
  role:              'user' | 'assistant' | 'tool' | 'system';
  kind:              string;
  content:           string;
  createdAt:         number;
  toolName?:         string;
  status?:           string;
  agentReporting?:   'brief' | 'standard';
  replyDisposition?: 'interim' | 'final';
  card?:             Record<string, unknown>;
}

export interface RemoteChatDoneEvent {
  type:           'chat.done';
  runId?:         string;
  messageId?:     string;
  conversationId: string;
  threadId:       string;
  content:        string;
}

export interface RemoteChatErrorEvent {
  type:           'chat.error';
  runId?:         string;
  messageId?:     string;
  conversationId: string;
  threadId:       string;
  code:           string;
  message:        string;
}

export interface RemoteCloudDeviceInfo {
  deviceId:   string | null;
  deviceName: string;
  reason:     'not_signed_in' | 'cloud_status_unavailable' | null;
}

export interface RemotePendingDecision {
  id:                     string;
  kind:                   'approval' | 'question';
  conversationId:         string;
  displayConversationId?: string;
  title:                  string;
  description?:   string;
  questions?:     Array<{ question: string; options: string[]; multiSelect?: boolean }>;
  createdAt?:     string;
  createdAtMs?:   number;
}

export interface RemoteHeartbeatStatus {
  threadId:        string;
  enabled:         boolean;
  intervalMinutes: number | null;
  message:         string;
  nextAt:          number | null;
  startedAt:       number | null;
  expiresAt:       number | null;
  paused:          boolean;
  actor:           string | null;
  defaultMessage:  string;
}

export interface RemoteHeartbeatUpdateInput {
  intervalMinutes: number | null;
  message?:        string;
  expiresAt?:      number | null;
}

export interface RemoteDiagnosticsReport {
  ok:             boolean;
  checkedAt:      string;
  desktopHost:    string;
  appVersion:     string;
  tailscale: {
    viaHttps:       boolean;
    dnsName:        string | null;
    tailnetName:    string | null;
    servePort:      number;
    callerLogin:    string | null;
    loginMatched:   boolean;
  };
  session: {
    authenticated:  boolean;
    sessionId:      string | null;
    deviceName:     string | null;
  };
  runtime: {
    postgresReady:  boolean;
    wsHubConnected: boolean;
    openChatTabs:   number;
    activeRuns:     number;
  };
  config: {
    requireTailscaleLogin: boolean;
    defaultAgentId:        string;
  };
}
