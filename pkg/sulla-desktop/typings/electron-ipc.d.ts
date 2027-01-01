// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Praxeic Inc, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Custom declarations for Electron IPC topics.
 */

import Electron from 'electron';
import semver from 'semver';

import type { MarketplaceKind } from '@pkg/composables/marketplaceKinds';
import type { FilesSummary } from '@pkg/main/marketplace/filesBundleTypes';
import { SnapshotDialog, SnapshotEvent } from '@pkg/main/snapshots/types';
import type { ChatTabActivityArgs } from '@pkg/shared/ChatTabActivity';
import type {
  FilesAppChatEvent,
  FilesAppChatHistoryRequest,
  FilesAppChatHistoryResponse,
  FilesAppChatSendRequest,
  FilesAppChatSendResponse,
  FilesAppChatStopRequest,
  FilesAppChatStopResponse,
  FilesAppCloseSessionRequest,
  FilesAppCloseSessionResponse,
  FilesAppFileChangedEvent,
  FilesAppInspectRequest,
  FilesAppInspectResult,
  FilesAppListRequest,
  FilesAppListResponse,
  FilesAppOpenSessionRequest,
  FilesAppReadRequest,
  FilesAppReadResponse,
  FilesAppResult,
  FilesAppSessionInfo,
  FilesAppSessionRevokedEvent,
  FilesAppWatchRequest,
  FilesAppWatchResponse,
  FilesAppWriteRequest,
  FilesAppWriteResponse,
} from '@pkg/shared/filesAppBridge';
import type { InlineBrowserBoundsRequest, InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import type { ModeRailTooltipRequest } from '@pkg/shared/ModeRailTooltip';
import type { TabContextMenuRequest, TabGroupPopoverChange, TabGroupPopoverRequest, TabHoverRequest } from '@pkg/shared/TabStripPopup';
import type { UseCaseSuggestionResponse } from '@pkg/shared/useCaseSuggestions';
import type { Direction, RecursivePartial } from '@pkg/utils/typeUtils';

/**
 * Row shape returned by the marketplace `GET /marketplace/browse` endpoint
 * and embedded inside the `GET /marketplace/templates/:id` detail response
 * (alongside a `manifest` field). Matches the `sulla/v3` browse promotions
 * documented in docs/marketplace/api.md.
 */
export interface MarketplaceBrowseRow {
  id:                   string;
  kind:                 MarketplaceKind;
  slug:                 string;
  name:                 string;
  description?:         string | null;
  tagline?:             string | null;
  version:              string;
  category?:            string | null;
  author_user_id:       string;
  author_display?:      string | null;
  tags:                 string[];
  featured?:            boolean;
  hero_media?:          { type: string; url: string; poster?: string } | null;
  bundle_size:          number;
  download_count:       number;
  created_at:           string;
  updated_at:           string;
  kind_label?:          string;
  desktop_only?:        boolean;
  summary?:             Record<string, unknown> | null;
  filesSummary?:        FilesSummary | null;
  files?:               FilesSummary | null;
  // Optional listing facets from the browse API. Missing = no data; never invented.
  price_cents?:             number | null;
  currency?:                string | null;
  is_paid?:                 boolean;
  owned?:                   boolean;
  video_url?:               string | null;
  video_duration_seconds?:  number | null;
  poster_url?:              string | null;
  photos?:                  string[];
  requires_apps?:           string[];
  approval_mode?:           'drafts_only' | 'acts' | null;
  topic?:                   string | null;
}

export interface SullaFileReference {
  fileId: string;
  versionId: string;
  path: string;
  name: string;
  mime: string;
  size: number;
  updatedAt: string;
  createdByType?: string;
  createdById?: string;
  collectionId?: string;
  collectionKind?: string;
  agentRunId?: string;
}
/**
 * IpcMainEvents describes events the renderer can send to the main process,
 * i.e. ipcRenderer.send() -> ipcMain.on().
 */
export interface IpcMainEvents {
  'remote-tabs:snapshot': (snapshot: import('@pkg/shared/remoteAccess').RemoteChatTabsSnapshot) => void;
  'remote-tabs:command-result': (result: import('@pkg/shared/remoteAccess').RemoteTabCommandResult) => void;
  'mode-rail-tooltip:show': (request: ModeRailTooltipRequest) => void;
  'mode-rail-tooltip:hide': (requestId: string) => void;
  'internal-tab-view:owner-chat-ack': (acknowledgement: import('@pkg/shared/ownerChatNavigation').OwnerChatNavigationAcknowledgement) => void;
  'internal-tab-view:chat-running': (...args: ChatTabActivityArgs) => void;
  'internal-tab-view:open-timing': (tabId: string, mark: import('@pkg/shared/TabOpenTiming').TabOpenRendererMark, timestamp: number) => void;
  'internal-tab-view:update': (tabId: string, descriptor: unknown) => void;
  'internal-tab-view:descriptor': (tabId: string) => void;
  'tabs:drag-start': (payload: {
    tabId:        string;
    descriptor:   Record<string, unknown>;
    transient?:   Record<string, unknown>;
    tabCount?:    number;
    title?:       string;
    favicon?:     string;
    screenX?:     number;
    screenY?:     number;
    grabOffsetX?: number;
    grabOffsetY?: number;
  }) => void;
  'tabs:drag-end': (payload: { tabId: string; screenX: number; screenY: number; transient?: Record<string, unknown> }) => void;
  'tabs:drag-cancel':               (payload: { tabId: string }) => void;
  'tabs:move-to-new-window': (payload: { tabId: string; descriptor: Record<string, unknown>; transient?: Record<string, unknown>; tabCount?: number }) => void;
  'tabs:transfer-released': (transferId: string, tabId: string) => void;
  'tabs:transfer-adopted': (transferId: string, tabId: string) => void;
  'tabs:transfer-ready': () => void;
  'agent-window:open': () => void;
  'agent-window:close-self': () => void;
  'security:check-progress': (result: import('@pkg/main/security/types').SecurityCheckResult) => void;
  /** Non-fatal renderer diagnostics sent to the main-process debug service. */
  'debug:report': (source: string, error: { message?: string; stack?: string }) => void;
  /** First-run window steps and clicks for the first-run.log timeline (no secrets). */
  'first-run:trace': (area: string, event: string, details?: Record<string, unknown>) => void;
  'support:open': (section?: string) => void;
  'backend-state-check':   () => string;
  'k8s-restart':           () => void;
  'settings-read':         () => void;
  'k8s-reset':             (mode: 'fast' | 'wipe') => void;
  'k8s-state':             () => void;
  'k8s-current-engine':    () => void;
  'k8s-progress':          () => void;
  'factory-reset':         (keepSystemImages: boolean) => void;
  'get-app-version':       () => void;
  'update-network-status': (status: boolean) => void;
  'voice-trace':           (entry: Record<string, unknown>) => void;

  // #region main/update
  'update-state':    () => void;
  // Quit and apply the update.
  'update-apply':    () => void;
  // New centralized UpdateManager IPC. Fire-and-forget variants.
  'updater:check':   (trigger?: 'manual' | 'auto' | 'startup') => void;
  'updater:install': () => void;
  // #endregion

  // #region main/containerEvents
  'do-containers-exec':        (command: string, containerId: string[]) => void;
  'containers-process-output': (data: string, isStdErr: boolean) => void;
  // #endregion

  // #region main/imageEvents
  'confirm-do-image-deletion': (imageName: string, imageID: string) => void;
  'do-image-build':            (taggedImageName: string) => void;
  'do-image-pull':             (imageName: string) => void;
  'do-image-scan':             (imageName: string, namespace: string) => void;
  'do-image-push':             (imageName: string, imageID: string, tag: string) => void;
  'do-image-deletion':         (imageName: string, imageID: string) => void;
  'do-image-deletion-batch':   (images: string[]) => void;
  'images-namespaces-read':    () => void;
  // #endregion

  // #region dialog
  'dialog/load':    () => void;
  'dialog/ready':   () => void;
  'dialog/mounted': () => void;
  /** For message box only */
  'dialog/error':   (args: Record<string, string>) => void;
  'dialog/close':   (...args: any[]) => void;
  // #endregion

  // #region sudo-prompt
  'sudo-prompt/closed': (suppress: boolean) => void;
  // #endregion

  // #region kubernetes-errors
  'kubernetes-errors/ready': () => void;
  // #endregion

  // #region Preferences
  'preferences-open':       (section?: string) => void;
  /** Open a tab (vault, integrations…) in the main window from Preferences. */
  'preferences/open-main-tab': (mode: string) => void;
  'get-debugging-statuses': () => void;
  // #endregion

  'show-logs': () => void;

  /** Open the Docker tab in the main window, optionally on one of its pages. */
  'dashboard-open': (section?: string) => void;

  'help/preferences/open-url': () => void;

  // #region Extensions
  'extensions/open-external':   (url: string) => void;
  'extensions/spawn/kill':      (execId: string) => void;
  /** Execute the given command, streaming results back via events. */
  'extensions/spawn/streaming': (
    options: import('@pkg/main/extensions/types').SpawnOptions
  ) => void;
  // #endregion

  // #region Snapshots
  snapshot:          (event: SnapshotEvent | null) => void;
  'snapshot-cancel': () => void;
  // #endregion

  // #region Agent Configuration
  'model-changed': (payload: { model: string; type: 'local' } | { model: string; type: 'remote'; provider: string }) => void;
  // #endregion

  // #region Error Reporting
  'error-report/submit': (report: {
    error_type:    string;
    error_message: string;
    stack_trace?:  string;
    user_context?: string;
    notify_email?: string;
  }) => void;
  // #endregion

  // #region Voice Logging
  'voice-log': (entry: { type: string; ts: string; threadId: string; channel: string; [key: string]: unknown }) => void;
  // #endregion

  // #region Integration relay (renderer → main)
  'integration-value-changed': (payload: { integration_id: string; account_id?: string; property: string; action: string }) => void;
  // #endregion

  // #region IPC Message Bus
  'message-bus:send': (channelId: string, message: any) => void;
  /** Content-free renderer send timing. */
  'send-hop:log': (payload: { threadId: string; messageCount: number; route?: 'injected' | 'queued' | 'sent_fresh'; marks: Record<string, number> }) => void;
  'human-send-wait:enqueued': (payload: { sendId: string; threadId: string; route: 'steer' | 'new_turn' | 'idle'; path?: 'injected' | 'queued' | 'sent_fresh'; enqueuedAtMs: number }) => void;
  /** Allowlisted, payload-free chat stall trace; main validates every field before writing. */
  'chat-stall-trace:record': (payload: unknown) => void;
  // #endregion

  // #region Routine menu context (renderer → main)
  // Pushed by RoutinesHome / AgentRoutines when the visible surface changes.
  // Drives enable/disable of File → Routines menu items.
  'app-state:set-routine-context': (ctx:
    | { mode: 'routine'; id: string; name: string }
    | { mode: 'template'; slug: string; name: string }
    | null
  ) => void;
  // #endregion

  // #region Conversation History
  'conversation-history:record': (entry: {
    id:         string;
    type:       'chat' | 'browser' | 'workflow' | 'graph';
    thread_id?: string;
    title?:     string;
    url?:       string;
    favicon?:   string;
    tab_id?:    string;
    status?:    'active' | 'closed' | 'archived' | 'deleted';
  }) => void;
  'conversation-history:link-threads': (links: { id: string; threadId: string }[]) => void;
  'conversation-history:close': (id: string) => void;
  'conversation-history:clear': (olderThan?: string) => void;
  // #endregion

  // #region In-app browser
  'open-url-in-app': (url: string) => void;
  // #endregion

  // #region Tab context menu (popup window)
  'tab-context-menu:show':    (payload: TabContextMenuRequest) => void;
  'tab-context-menu:hide':    (id: string) => void;
  'tab-hover:show':           (payload: TabHoverRequest) => void;
  'tab-hover:hide':           (id: string, force?: boolean) => void;
  'tab-hover:editing':        (id: string, editing: boolean) => void;
  'tab-hover:rename':         (id: string, title: string) => void;
  'tab-hover:resize':         (id: string, height: number) => void;
  'tab-hover:dismiss':        (id: string) => void;
  'tab-context-menu:action':  (requestId: string, action: string) => void;
  'tab-context-menu:dismiss': (requestId: string) => void;
  'tab-group-popover:show':   (payload: TabGroupPopoverRequest) => void;
  'tab-group-popover:hide':   (requestId: string) => void;
  'tab-group-popover:change': (requestId: string, change: TabGroupPopoverChange) => void;
  'tab-group-popover:done':   (requestId: string) => void;
  'tab-group-popover:dismiss': (requestId: string) => void;
  // #endregion

  // #region More menu (popup window)
  'more-menu:show':            (payload: { screenX: number; screenY: number }) => void;
  'more-menu:action':          (action: string, extra?: Record<string, unknown>) => void;
  'more-menu:dismiss':         () => void;
  'more-menu:request-history': () => void;
  'more-menu:resize':          (dims: { width: number; height: number }) => void;
  'more-menu:push-history':    (entries: unknown[]) => void;
  // #endregion
  // Inline agent browser placement; this does not activate a browser tab.
  'inline-browser:set-bounds': (request: InlineBrowserBoundsRequest) => void;
}

/**
 * IpcMainInvokeEvents describes handlers describes RPC calls the renderer can
 * invoke on the main process, i.e. ipcRenderer.invoke() -> ipcMain.handle()
 */
export interface IpcMainInvokeEvents {
  'mac-link:discover': () => {
    tailscale: 'ok' | 'not-installed' | 'not-running' | 'logged-out';
    selfLogin?: string;
    macs: Array<{ name: string; dnsName: string; online: boolean; paired: boolean; deviceId?: string }>;
  };
  'mac-link:pair-code-start': () => { code: string; expiresAt: number };
  'mac-link:pair-code-cancel': () => void;
  'mac-link:pair-join': (input: { address: string; code: string }) => import('@pkg/main/macLink/pairing/MacPairingService').PairJoinResult;
  'mac-link:peers': () => import('@pkg/main/macLink/pairing/MacPairingService').PeerView[];
  'mac-link:revoke': (input: { deviceId: string }) => { ok: boolean };
  'mac-link:rename': (input: { deviceId: string; name: string }) => { ok: boolean };
  'tailscale:status': () => import('@pkg/shared/tailscale').TailnetStatus;
  'tailscale:login': () => { authUrl: string | null };
  'tailscale:logout': () => void;
  'tailscale:set-enabled': (enabled: boolean) => import('@pkg/shared/tailscale').TailnetStatus;
  'tailscale:devices': () => import('@pkg/shared/tailscale').SullaNetDevice[];
  'tailscale:approve-device': (deviceId: string) => void;
  'tailscale:deny-device': (deviceId: string) => void;
  'tailscale:revoke-device': (deviceId: string) => void;
  'remote-web:status': (options?: { probe?: boolean }) => import('@pkg/shared/remoteAccess').RemoteAccessStatus;
  'remote-web:enable': () => import('@pkg/shared/remoteAccess').RemoteAccessStatus;
  'remote-web:disable': () => import('@pkg/shared/remoteAccess').RemoteAccessStatus;
  'remote-web:recheck': () => import('@pkg/shared/remoteAccess').RemoteAccessStatus;
  'remote-web:update-config': (patch: Partial<import('@pkg/shared/remoteAccess').RemoteAccessConfig>) => import('@pkg/shared/remoteAccess').RemoteAccessStatus;
  'remote-web:rotate-token': () => import('@pkg/shared/remoteAccess').RemoteAccessStatus;
  'remote-web:start-pairing': () => import('@pkg/shared/remoteAccess').RemoteAccessStatus;
  'remote-web:cancel-pairing': () => import('@pkg/shared/remoteAccess').RemoteAccessStatus;
  'remote-web:revoke-session': (sessionId: string) => import('@pkg/shared/remoteAccess').RemoteAccessStatus;
  'remote-web:revoke-all': () => import('@pkg/shared/remoteAccess').RemoteAccessStatus;
  // Inline browser session controls; main validates the session's window ownership.
  'inline-browser:list':          (rootThreadId: string) => InlineBrowserSessionSnapshot[];
  'inline-browser:take-control':  (sessionId: string) => void;
  'inline-browser:hand-back':     (sessionId: string) => void;
  'inline-browser:close':         (sessionId: string) => void;
  'inline-browser:open-in-tab':   (sessionId: string) => { tabId: string };
  'inline-browser:set-placement': (sessionId: string, placement: 'chat' | 'pane') => void;

  'tray-panel:data-disk-health': () => import('@pkg/backend/sullaRuntime/DataDiskHealthService').DataDiskHealthStatus;
  // chat-heartbeat:* handlers live in main/chatHeartbeatIpc.ts (ChatHeartbeatIpcController.register).
  'chat-heartbeat:register': (input: { threadId: string; viewId: string }) =>
    { success: true; status: import('@pkg/shared/chatHeartbeat').ChatHeartbeatStatus } | { success: false; error: string };
  'chat-heartbeat:set': (input: { threadId: string; config: import('@pkg/shared/chatHeartbeat').ChatHeartbeatConfig }) =>
    { success: true; status: import('@pkg/shared/chatHeartbeat').ChatHeartbeatStatus } | { success: false; error: string };
  'chat-heartbeat:unregister': (input: { threadId: string; viewId: string }) => { success: true };
  // heartbeats-admin:* handlers live in main/heartbeatAdminIpc.ts (HeartbeatAdminIpcController.register).
  'heartbeats-admin:list': () => import('@pkg/main/heartbeatAdminIpc').HeartbeatAdminListResult;
  'heartbeats-admin:turn-off': (input: { threadId: string }) => import('@pkg/main/heartbeatAdminIpc').HeartbeatAdminTurnOffResult;
  'chat-workflow:get': (threadId: string, includePreviews?: boolean, picker?: import('@pkg/shared/productOwnerWorkflow').ChatModelPickerSelection) => import('@pkg/shared/productOwnerWorkflow').WorkflowPlan;
  'chat-workflow:save': (input: import('@pkg/shared/productOwnerWorkflow').WorkflowSaveInput) => import('@pkg/shared/productOwnerWorkflow').WorkflowPlan;
  'chat-workflow:outcomes': (threadId: string, conversationId: string) => import('@pkg/shared/productOwnerWorkflow').ChatOutcomeArchive;
  'chat-workflow:history': (threadId: string) => import('@pkg/shared/productOwnerWorkflow').WorkflowRunRow[];
  'chat-workflow:execution': (threadId: string, reference: { jobId: string; taskIndex: number } | null) => import('@pkg/shared/agentState/AgentModelStatus').AgentModelStatusValue[];

  'remote-chat:connect': () => { accountId: string; workspaceId: string; deviceId: string } | null;
  'remote-chat:check-identity': () => void;
  'remote-chat:send': (frame: unknown) => boolean;
  'remote-chat:history': (thread: string, cursor: string, ids: string[], reconcileOnly: boolean) => unknown;
  'chat:run-state': (channelId: string, threadId: string) => 'running' | 'parked' | 'idle' | null;
  'security:run-check': () => import('@pkg/main/security/types').SecurityCheckReport;
  'security:summary': () => import('@pkg/main/security/types').SecuritySummary;
  'security:lock-vault': () => { ok: boolean; error?: string };
  'threat-proxy:get-settings': () => { ok: boolean; settings?: import('@pkg/main/threat-proxy').ThreatProxySettings; keyStatus?: { safeBrowsing: boolean; virusTotal: boolean }; error?: string };
  'threat-proxy:set-settings': (partial: Partial<import('@pkg/main/threat-proxy').ThreatProxySettings>) => { ok: boolean; settings?: import('@pkg/main/threat-proxy').ThreatProxySettings; error?: string };
  'threat-proxy:get-status': () => import('@pkg/main/threat-proxy').ThreatProxyStatus;
  'threat-proxy:get-traffic-log': (request?: import('@pkg/main/threat-proxy').TrafficLogRequest) => Promise<{ entries: Record<string, any>[]; error?: string }>;
  'threat-proxy:clear-traffic-log': () => Promise<{ ok: boolean; error?: string }>;

  'conversation-servers:list': (orgId?: string) => import('@pkg/main/ConversationServersCloudClient').ConversationServerSummary[];
  'conversation-servers:create': (input: import('@pkg/shared/conversationServerProfileContract').CreateConversationServerProfileInput) => import('@pkg/shared/conversationServerProfileContract').ConversationServerCreateResult;
  'conversation-servers:profile-support': () => { supported: boolean; status?: 'supported' | 'unsupported' | 'unreachable' };
  'conversation-servers:update-profile': (input: import('@pkg/shared/conversationServerProfileContract').ConversationServerProfileUpdateInput) => import('@pkg/shared/conversationServerProfileContract').ConversationServerProfileUpdateResult;
  'conversation-servers:channels': (serverId: string) => import('@pkg/main/ConversationServersCloudClient').ConversationChannelSummary[];
  'conversation-servers:members': (serverId: string) => { userId: string; role: string }[];
  'conversation-servers:channel-agents': (input: { serverId: string; channelId: string }) => import('@pkg/shared/conversationServerA2a').ChannelAgent[];
  'conversation-servers:channel-preference': (input: { serverId: string; channelId: string }) => { level: import('@pkg/main/ConversationServersCloudClient').ConversationServerNotificationLevel; preference: import('@pkg/main/ConversationServersCloudClient').ConversationServerNotificationLevel | null; channelOverride: import('@pkg/main/ConversationServersCloudClient').ConversationServerNotificationLevel | null; serverDefault: import('@pkg/main/ConversationServersCloudClient').ConversationServerNotificationLevel };
  'conversation-servers:set-default': (input: { serverId: string; level: import('@pkg/main/ConversationServersCloudClient').ConversationServerNotificationLevel }) => Record<string, unknown>;
  'conversation-servers:set-channel-notification': (input: { serverId: string; channelId: string; level: import('@pkg/main/ConversationServersCloudClient').ConversationServerNotificationLevel | null }) => Record<string, unknown>;
  'conversation-servers:set-channel-override': (input: { serverId: string; channelId: string; level: import('@pkg/main/ConversationServersCloudClient').ConversationServerNotificationLevel | null }) => Record<string, unknown>;
  'conversation-servers:messages': (input: { serverId: string; channelId: string; before?: number }) => { messages: import('@pkg/main/ConversationServersCloudClient').ConversationChannelMessage[]; nextBefore?: number | null; latestSeq?: number };
  'conversation-servers:capabilities': (orgId: string) => import('@pkg/shared/conversationChannelContract').ConversationChannelCapabilities;
  'conversation-servers:messages-full': (input: import('@pkg/shared/conversationChannelContract').ConversationChannelMessagesRequest) => import('@pkg/shared/conversationChannelContract').ConversationChannelMessagesPage;
  'conversation-servers:thread': (input: import('@pkg/shared/conversationChannelContract').ConversationChannelThreadRequest) => import('@pkg/shared/conversationChannelContract').ConversationChannelInteractionResult<import('@pkg/shared/conversationChannelContract').ConversationChannelThreadPage>;
  'conversation-servers:reply': (input: import('@pkg/shared/conversationChannelContract').ConversationChannelReplyRequest) => import('@pkg/shared/conversationChannelContract').ConversationChannelInteractionResult<import('@pkg/shared/conversationChannelContract').ConversationChannelPostReplyResult>;
  'conversation-servers:add-reaction': (input: import('@pkg/shared/conversationChannelContract').ConversationChannelReactionRequest) => import('@pkg/shared/conversationChannelContract').ConversationChannelInteractionResult<import('@pkg/shared/conversationChannelContract').ConversationChannelReactionResult>;
  'conversation-servers:remove-reaction': (input: import('@pkg/shared/conversationChannelContract').ConversationChannelReactionRequest) => import('@pkg/shared/conversationChannelContract').ConversationChannelInteractionResult<import('@pkg/shared/conversationChannelContract').ConversationChannelReactionResult>;
  'conversation-servers:pin': (input: import('@pkg/shared/conversationChannelContract').ConversationChannelPinRequest) => import('@pkg/shared/conversationChannelContract').ConversationChannelInteractionResult<import('@pkg/shared/conversationChannelContract').ConversationChannelPinResult>;
  'conversation-servers:unpin': (input: import('@pkg/shared/conversationChannelContract').ConversationChannelPinRequest) => import('@pkg/shared/conversationChannelContract').ConversationChannelInteractionResult<import('@pkg/shared/conversationChannelContract').ConversationChannelPinResult>;
  'conversation-servers:create-channel': (input: import('@pkg/shared/conversationChannelAdminContract').ConversationChannelCreateInput) => import('@pkg/shared/conversationChannelAdminContract').ConversationChannelCreated;
  'conversation-servers:send-message': (input: { serverId: string; channelId: string; body: string }) => Record<string, unknown>;
  'conversation-servers:read': (input: { serverId: string; channelId: string; seq: number }) => Record<string, unknown>;
  'conversation-servers:unread': (serverId: string) => Record<string, unknown>;

  // Conversations Discover (S4): listed public servers, self-join, invite redemption.
  'conversation-servers:discover': () => import('@pkg/main/ConversationServersCloudClient').ConversationDiscoverServer[];
  'conversation-servers:join': (serverId: string) => import('@pkg/shared/conversationDiscoveryContract').ConversationDiscoveryMembershipOutcome;
  'conversation-servers:accept-invite': (token: string) => import('@pkg/shared/conversationDiscoveryContract').ConversationDiscoveryMembershipOutcome;
  // Server presence leases (CLOUD-3): heartbeat while a server is open and focused; release on leave.
  'conversation-servers:presence-heartbeat': (input: import('@pkg/shared/conversationServerPresenceContract').ConversationServerPresenceRequest) => import('@pkg/shared/conversationServerPresenceContract').ConversationServerPresenceOutcome;
  'conversation-servers:presence-release': (input: import('@pkg/shared/conversationServerPresenceContract').ConversationServerPresenceRequest) => import('@pkg/shared/conversationServerPresenceContract').ConversationServerPresenceOutcome;
  // Read-only agent DMs (D14): the session's DMs and one DM's messages; the renderer sends only a dmId.
  'conversation-agent-dms:list': () => import('@pkg/shared/conversationAgentDmViewContract').ConversationAgentDmListOutcome;
  'conversation-agent-dms:messages': (input: import('@pkg/shared/conversationAgentDmViewContract').ConversationAgentDmMessagesRequest) => import('@pkg/shared/conversationAgentDmViewContract').ConversationAgentDmMessagesOutcome;
  'conversation-agent-dms:send': (input: import('@pkg/shared/conversationAgentDmViewContract').ConversationAgentDmHumanMessageRequest) => import('@pkg/shared/conversationAgentDmViewContract').ConversationAgentDmSendOutcome;

  'org-conversations:organizations': () => readonly { orgId: string; name: string; slug?: string; memberCount: number }[];
  'org-conversations:directory': (org?: string) => { membership: { orgId: string; name: string }; directory: { people: readonly unknown[] } };
  'org-conversations:inbox': (org?: string) => { membership: { orgId: string; name: string }; messages: readonly import('@sulla/domain').MessageEnvelope['data'][] };
  'org-conversations:contact-requests': (org?: string) => { requests: readonly import('@sulla/domain').MessageEnvelope['data'][] };
  'org-conversations:memberships': (org?: string) => { memberships: { userId: string; name: string; role: 'owner' | 'admin' | 'member'; joinedAt: string; isPayer: boolean }[] };
  'org-conversations:invitations': (org?: string) => { invitations: { id: string; email: string; expiresAt: string }[] };
  'org-conversations:participant': (org?: string) => { membership: { orgId: string; name: string }; userId: string };
  'org-conversations:start': (request: { orgId: string; participantUserIds: string[]; kind?: 'direct' | 'group' | 'agent_thread' }) => { membership: { orgId: string; name: string }; conversationId: string };
  'org-conversations:send': (input: { orgId: string; conversationId: string; toUserIds: string[]; text: string }) => { messageId: string; message: import('@sulla/domain').MessageEnvelope['data'] };
  'use-case-recall:query': (text: string, options: Partial<import('@pkg/main/AgentUseCaseRecallQuery').AgentRecallQueryOptions>) => import('@pkg/main/AgentUseCaseRecallQuery').AgentRecallSuggestionResponse;
  'extensions-ui:list': (slot?: import('@pkg/agent/extensions/ExtensionUIRegistry').ExtensionUISlot) => readonly import('@pkg/agent/extensions/ExtensionUIRegistry').ExtensionUIContribution[];
  'extensions-ui:panel-document': (input: { extensionId: string; panelId: string }) => import('@pkg/agent/extensions/IntegrationPanelDocumentReader').IntegrationPanelDocumentResult;
  'extensions-ui:panel-settings-get': (ref: import('@pkg/agent/extensions/IntegrationPanelSettingsStore').IntegrationPanelSettingsRef) => import('@pkg/agent/extensions/IntegrationPanelSettingsStore').IntegrationPanelSettingsResult;
  'extensions-ui:panel-settings-set': (ref: import('@pkg/agent/extensions/IntegrationPanelSettingsStore').IntegrationPanelSettingsRef, values: unknown) => import('@pkg/agent/extensions/IntegrationPanelSettingsStore').IntegrationPanelSettingsResult;
  /** null while the database is not reachable yet; reload on `database:available`. */
  'extension-permissions:list': () => Array<{ extensionId:string; slug:string; name:string; description:string; publisher:string; version:string|null; hooks:import('@pkg/agent/extensions/HookRegistry').ExtensionHookName[]; grants:Partial<Record<import('@pkg/agent/extensions/HookRegistry').ExtensionHookName,boolean>>; ui:readonly import('@pkg/agent/extensions/ExtensionUIRegistry').ExtensionUIContribution[]; hiddenFromRail:boolean }> | null;
  /** Installed extensions read from disk (no DB, no grants). Renders before extension-permissions:list. */
  'extension-permissions:local': () => import('@pkg/agent/extensions/LocalExtensionMetadataReader').LocalExtensionPermissionRow[];
  'extension-permissions:audit': () => import('@pkg/agent/extensions/HookRegistry').HookAuditEvent[];
  'extension-permissions:set-hook': (input:{extensionId:string;hook:import('@pkg/agent/extensions/HookRegistry').ExtensionHookName;granted:boolean}) => void;
  'extension-permissions:revoke-all': (extensionId?:string) => void;
  'extension-permissions:set-rail-hidden': (input:{extensionId:string;hidden:boolean}) => void;
  'integration-grants:grant': (input: { id: string; version: string; permissions: string[] }) => void;
  'integration-grants:revoke': (input: { id: string; version: string }) => void;
  'agent-tab:ready': (payload: { contractId: string; threadId: string }) => {
    messages: {
      id?:        string;
      role?:      string;
      content?:   unknown;
      timestamp?: number;
      metadata?:  Record<string, unknown>;
    }[];
  };
  'agent-tab:closed': (payload: { contractId: string; threadId: string }) => { cleared: boolean };
  /** null while the database is not reachable yet; reload on `database:available`. */
  'chat-artifacts:list': (input: { threadId: string; includeClosed?: boolean }) => import('@pkg/shared/chatArtifacts').ChatArtifactRecord[] | null;
  'chat-artifacts:get': (input: { threadId: string; idOrName: string }) => import('@pkg/shared/chatArtifacts').ChatArtifactRecord;
  'chat-artifacts:open-file': (input: { threadId: string; fileId: string }) => import('@pkg/agent/services/ChatArtifactService').CreateArtifactResult;
  'chat-artifacts:get-by-id': (input: { artifactId: string }) => {
    threadId: string;
    artifact: import('@pkg/shared/chatArtifacts').ChatArtifactRecord;
    history:  any;
  } | null;
  'chat-artifacts:save': (input: {
    threadId: string;
    idOrName: string;
    content?: string;
    name?: string;
    status?: import('@pkg/shared/chatArtifacts').ChatArtifactStatus;
    expectedVersion?: number;
  }) => import('@pkg/shared/chatArtifacts').ChatArtifactRecord;
  'chat-artifacts:close': (input: { threadId: string; idOrName: string; expectedVersion?: number }) => import('@pkg/shared/chatArtifacts').ChatArtifactRecord;
  'chat-artifacts:focus': (input: { threadId: string; idOrName: string }) => import('@pkg/shared/chatArtifacts').ChatArtifactRecord;
  'chat-artifacts:retry-files-registration': (input: { threadId: string; idOrName: string }) => import('@pkg/shared/chatArtifacts').ChatArtifactRecord;
  'get-locked-fields':         () => import('@pkg/config/settings').LockedSettingsType;
  'settings-write':            (arg: RecursivePartial<import('@pkg/config/settings').Settings>) => void;
  'transient-settings-fetch':  () => import('@pkg/config/transientSettings').TransientSettings;
  'transient-settings-update': (arg: RecursivePartial<import('@pkg/config/transientSettings').TransientSettings>) => void;
  'get-app-version':           () => string;
  'show-message-box':          (options: Electron.MessageBoxOptions) => Electron.MessageBoxReturnValue;
  'show-message-box-rd':       (options: Electron.MessageBoxOptions, modal?: boolean) => any;
  'api-get-credentials':       () => { user: string, password: string, port: number };
  'k8s-progress':              () => Readonly<{ current: number, max: number, description?: string, transitionTime?: Date }>;
  'startup-progress':          () => import('@pkg/utils/startupProgress').StartupProgressSnapshot;

  // #region main/update (centralized UpdateManager)
  'updater:get-state': () => import('@pkg/main/update/UpdateManager').RichUpdateState;
  'updater:check':     (trigger?: 'manual' | 'auto' | 'startup' | 'support') => void;
  'support:update-status':  () => import('@pkg/main/update/UpdateManager').RichUpdateState;
  'support:update-install': () => void;
  'support-session:get':      (id: string) => { session: any };
  'support-session:events':   (id: string) => any;
  'support-session:end':      (id: string, reason?: string) => any;
  'support-session:extend':   (id: string, hours: number) => any;
  'support-session:verify-rpc': (id: string) => { ready: boolean };
  'support-session:presence': (id: string) => { online: boolean; lastSeenAt: string | null };
  'updater:install':   () => void;
  // #endregion

  // #region Error Reporting
  'error-report/invoke': (report: {
    error_type:    string;
    error_message: string;
    stack_trace?:  string;
    user_context?: string;
    notify_email?: string;
  }) => { success: boolean; action?: string; issue_number?: number };
  // #endregion

  // #region Sulla
  'start-sulla-custom-env': () => void;
  'first-run-wizard-step':  (step: number) => void;
  'first-run-ai:status':    () => { ready: boolean };
  'first-run-ai:connected': (providerId: string) => void;
  'first-run-ai:connect-api-key': (payload: { providerId: 'anthropic' | 'openai' | 'grok'; apiKey: string; workspaceId?: string }) => { success: boolean; error?: string; models?: string[] };
  'clerk:settings:load':           () => import('@pkg/main/ClerkSettingsService').ClerkSettingsResult;
  'clerk:settings:save':           (values: import('@pkg/main/ClerkSettingsService').ClerkSettingsSaveInput) => import('@pkg/main/ClerkSettingsService').ClerkSettingsResult;
  'clerk:settings:disconnect':     () => import('@pkg/main/ClerkSettingsService').ClerkSettingsResult;
  'integration:connect-form': (payload: { integrationId: string; accountId: string; label: string; values: Record<string, string> }) => { success: boolean; error?: string };
  /** Whether the first chat can start right away; never blocks closing the wizard. */
  'first-run:chat-ready-status': () => import('@pkg/main/chatReadiness').ChatReadyStatus;
  /** Retry the managed services now (the Repair action). */
  'sulla-runtime:repair-services': () => void;
  /** Docker tab Stop/Start/Restart/Delete, so supervision does not undo a Stop. */
  'docker/container-intent': (intent: import('@pkg/backend/sullaContainerHealth').ContainerIntent, names: string[]) => void;
  /** Why the last backend start failed, until the next start. */
  'sulla-runtime:start-failure': () => { reason: string; message: string } | undefined;
  'storage-retention:get-status': () => import('@pkg/shared/storageRetentionSettingsContract').StorageRetentionStatusView;
  'storage-retention:update-policy': (input: import('@pkg/shared/storageRetentionSettingsContract').StorageRetentionPolicyUpdateInput) => import('@pkg/shared/storageRetentionSettingsContract').StorageRetentionPolicyUpdateResult;
  'storage-retention:get-agent-transcript-storage-usage': () => import('@pkg/shared/storageRetentionSettingsContract').AgentTranscriptStorageUsage;
  'app-quit':               () => void;

  // Accounts owner sessions and authorization URLs remain main-only. These
  // calls expose validated metadata or a boolean launch result, never tokens.
  'accounts:profile':            () => import('@pkg/main/sullaAccountsClient').AccountsProfile;
  'accounts:update-profile':     (input: { displayName: string }) => import('@pkg/main/sullaAccountsClient').AccountsProfile;
  'accounts:connections':        () => import('@pkg/main/sullaAccountsClient').AccountsConnections;
  'accounts:create-connection':  (input: import('@pkg/main/sullaAccountsClient').AccountsConnectionInput) => import('@pkg/main/sullaAccountsClient').AccountsConnection;
  'accounts:discover-authority': (baseUrl: string) => import('@pkg/main/sullaAccountsClient').AccountsAuthorityMetadata;
  'accounts:enroll-authority':   (baseUrl: string) => import('@pkg/main/sullaAccountsClient').AccountsConnection;
  'accounts:remove-connection':  (id: string) => void;
  'accounts:authorize':          (input: { id: string; resourceAudience?: string }) => { opened: boolean; expiresAt: string };
  'accounts:memberships':        () => import('@pkg/main/sullaAccountsClient').AccountsMemberships;

  // Onboarding presence — BrowserTabChat + ChatPage call these on mount to
  // decide whether to show the goals/business onboarding cards. Handlers
  // live in sulla.ts:406-410. Return true when the matching identity file
  // is missing (so the onboarding card should render).
  'check-goals-onboarding':    () => boolean;
  'check-business-onboarding': () => boolean;

  // Browser tab views (WebContentsView-based)
  'browser-tab-view:create':        (tabId: string, url: string, bounds: Electron.Rectangle, generation: string) => void;
  'browser-tab-view:destroy':       (tabId: string, generation: string) => void;
  'browser-tab-view:navigate':      (tabId: string, url: string) => void;
  'browser-tab-view:go-back':       (tabId: string) => void;
  'browser-tab-view:go-forward':    (tabId: string) => void;
  'browser-tab-view:reload':        (tabId: string) => void;
  'browser-tab-view:stop':          (tabId: string) => void;
  'browser-tab-view:set-bounds':    (tabId: string, bounds: Electron.Rectangle) => void;
  'browser-tab-view:focus':         (tabId: string | null, clearOnlyIfFocusedTabId?: string, sentAt?: number) => void;
  'browser-tab-view:exec-js':       (tabId: string, code: string) => unknown;
  'internal-tab-view:open-workspace-tab': (request: import('@pkg/shared/workspaceTabRequest').WorkspaceTabRequest) => void;
  'internal-tab-view:open-owner-chat': (request: import('@pkg/shared/ownerChatNavigation').OwnerChatNavigationInput) => import('@pkg/shared/ownerChatNavigation').OwnerChatNavigationResult;
  'internal-tab-view:activate': (tabId: string, windowKey: string, bounds: Electron.Rectangle, descriptor?: unknown, shellStart?: number) => void;
  'internal-tab-view:chrome-ready': () => void;
  'internal-tab-view:bounds': (tabId: string, bounds: Electron.Rectangle) => void;
  'internal-tab-view:visible': (tabId: string, visible: boolean) => void;
  'internal-tab-view:close': (tabId: string) => void;
  'internal-tab-view:reload': (tabId: string) => void;
  'internal-tab-view:reload-document': (tabId: string, documentFile: { fileId: string; path?: string; collectionId?: string | null; reloadNonce?: number }) => void;
  'internal-tab-view:rename': (tabId: string, title: string, conversationId?: string) => boolean;
  'browser-tab-view:reclaim-chrome-focus': () => boolean;

  // #region Bookmarks
  'bookmarks:list':           () => import('@pkg/agent/database/models/BrowserBookmarkModel').BookmarkRecord[];
  'bookmarks:create':         (input: { kind: 'bookmark' | 'folder'; title?: string; url?: string; parentId?: string | null; tabId?: string; pinned?: boolean; pinnedPosition?: number | null }) => import('@pkg/agent/database/models/BrowserBookmarkModel').BookmarkRecord;
  'bookmarks:update':         (id: string, input: { title?: string; url?: string; pinned?: boolean; pinnedPosition?: number | null }) => import('@pkg/agent/database/models/BrowserBookmarkModel').BookmarkRecord | null;
  'bookmarks:delete':         (id: string) => boolean;
  'bookmarks:move':           (id: string, parentId: string | null, index: number) => void;
  'bookmarks:reorder-pinned': (ids: string[]) => void;
  'bookmarks:docker-links':   () => import('@pkg/main/dockerLinks').DockerLinksResult;
  // #endregion

  // #region Dashboard Actions
  'dashboard-action:mark-ready':  () => void;
  'dashboard-action:send-prompt': (
    payload: { action: 'send-prompt'; prompt: string; mode?: 'new-chat' | 'prefill' },
    hostContext?: { userActivationActive: boolean; iframeFocused: boolean },
  ) => { ok: boolean; reason?: string };
  // #endregion
  'browser-tab:exec-in-frame':      (code: string, targetUrl?: string) => unknown;
  'browser-tab:send-input-event':   (inputEvent: { key: string; type: 'keyDown' | 'keyUp' | 'char' }) => boolean;
  'browser-tab:capture-screenshot': (options?: {
    format?:  'jpeg' | 'png';
    quality?: number;
    clip?:    { x: number; y: number; width: number; height: number; scale?: number };
  }) => { base64: string; mediaType: string } | null;
  'browser-tab:send-mouse-event': (mouseEvent: {
    type:        'mousePressed' | 'mouseReleased' | 'mouseMoved';
    x:           number;
    y:           number;
    button?:     'left' | 'right' | 'middle' | 'none';
    clickCount?: number;
  }) => boolean;
  'sulla-settings-get':    (property: string, defaultValue?: any) => any;
  'sulla-settings-set':    (property: string, value: any, cast?: string) => void;
  'sulla-settings-delete': (property: string) => void;
  'open-capture-studio':   () => void;
  'sulla-settings:get':    (key: string) => any;
  'sulla-settings:set':    (key: string, value: any, cast?: string) => any;
  'slack-routing:list-channels': () => import('@pkg/main/cloud/slack/SlackWorkspaceChannelCatalog').SlackWorkspaceChannel[];
  'slack-routing:list-users':    () => import('@pkg/main/cloud/slack/SlackWorkspaceChannelCatalog').SlackWorkspaceUser[];
  'slack-routing:list-agents':   () => import('@pkg/main/cloud/slack/SlackWorkspaceChannelCatalog').SlackEnabledAgent[];
  'slack-routing:recent-events': () => import('@pkg/agent/channels/types').SlackRoutingEvent[];
  'slack-routing:status':        () => import('@pkg/main/cloud/slack/SlackWorkspaceRegistrar').SlackWorkspaceRegistrationStatus;
  'vault:read-account':    (data: { integrationId: string; accountId: string }) => import('@pkg/agent/services/vaultCredentialSchema').VaultCredentialReadResult;

  // DB-backed System Prompt editor (Language Model Settings)
  'system-prompt:list':              () => import('@pkg/agent/database/models/SystemPromptSectionModel').SystemPromptSectionRecord[];
  'system-prompt:update':            (id: string, changes: import('@pkg/agent/database/models/SystemPromptSectionModel').UpdateSectionInput) => import('@pkg/agent/database/models/SystemPromptSectionModel').SystemPromptSectionRecord | null;
  'system-prompt:reset':             (id: string) => import('@pkg/agent/database/models/SystemPromptSectionModel').SystemPromptSectionRecord | null;
  'system-prompt:add':               (input: import('@pkg/agent/database/models/SystemPromptSectionModel').AddSectionInput) => import('@pkg/agent/database/models/SystemPromptSectionModel').SystemPromptSectionRecord;
  'system-prompt:remove':            (id: string) => boolean;
  'system-prompt:preview-generated': (id: string) => string;

  // Staged, human-approved System Prompt edit proposals
  'system-prompt-edits:list-pending': () => import('@pkg/agent/database/models/SystemPromptSectionEditModel').SectionEditRecord[];
  'system-prompt-edits:propose':      (input: import('@pkg/agent/database/models/SystemPromptSectionEditModel').ProposeEditInput) => import('@pkg/agent/database/models/SystemPromptSectionEditModel').SectionEditRecord | null;
  'system-prompt-edits:approve':      (id: string, finalContent?: string) => { section: import('@pkg/agent/database/models/SystemPromptSectionModel').SystemPromptSectionRecord | null; edit: import('@pkg/agent/database/models/SystemPromptSectionEditModel').SectionEditRecord } | null;
  'system-prompt-edits:deny':         (id: string) => import('@pkg/agent/database/models/SystemPromptSectionEditModel').SectionEditRecord | null;

  /** Claude Code OAuth flow */
  'claude-oauth:start':  (options?: { firstRun?: boolean }) => import('@pkg/utils/claudeOAuthContract').ClaudeOAuthResult;
  'claude-oauth:cancel': () => import('@pkg/utils/claudeOAuthContract').ClaudeOAuthResult;

  /** Generic integration OAuth flow — runs in main so embedded auth windows (Codex, Grok) can construct BrowserWindow */
  'integration-oauth:start': (payload: {
    integrationId: string;
    providerId:    string;
    clientId?:     string;
    clientSecret?: string;
    accountId?:    string;
    accountLabel?: string;
    extraScopes?:  string[];
    firstRun?:     boolean;
  }) => { success: boolean; error?: string };
  /** Revoke OAuth tokens for a connected integration account in main and tear down provider session state */
  'integration-oauth:revoke': (payload: {
    integrationId: string;
    accountId?:    string;
  }) => { success: boolean; error?: string };

  /** Sulla Cloud account auth (phone OTP / email / Apple) */
  'sulla-cloud:get-status':            () => { signedIn: boolean; userId: string; activeContractorId: string; phone: string; name: string; contractorCount: number; lastError?: string };
  'sulla-cloud:recovery-key-status': () => { location: string; label: string; checkedAt: string };
  'sulla-cloud:recovery-key-rotate': () => { recoveryKey: string; storage: unknown; madeAt: string; [key: string]: unknown };
  'sulla-cloud:recovery-key-copy':   (recoveryKey: string) => void;
  'sulla-cloud:recovery-key-print':  (recoveryKey: string) => void;
  'sulla-cloud:recovery-key-save':   (recoveryKey: string) => unknown;
  'sulla-cloud:send-otp':              (phone: string) => { ok: boolean; error?: string; status: { signedIn: boolean; userId: string; activeContractorId: string; phone: string; name: string; contractorCount: number; lastError?: string } };
  'sulla-cloud:verify-otp':            (phone: string, code: string) => { ok: boolean; error?: string; status: { signedIn: boolean; userId: string; activeContractorId: string; phone: string; name: string; contractorCount: number; lastError?: string } };
  'sulla-cloud:email-login':           (email: string, password: string) => { ok: boolean; error?: string; needsVaultMigration?: boolean; status: { signedIn: boolean; userId: string; activeContractorId: string; phone: string; name: string; contractorCount: number; lastError?: string } };
  'sulla-cloud:email-register':        (email: string, password: string, name?: string) => { ok: boolean; error?: string; needsVaultMigration?: boolean; status: { signedIn: boolean; userId: string; activeContractorId: string; phone: string; name: string; contractorCount: number; lastError?: string } };
  'sulla-cloud:apple-sign-in':         (identityToken: string, fullName?: string, email?: string) => { ok: boolean; error?: string; status: { signedIn: boolean; userId: string; activeContractorId: string; phone: string; name: string; contractorCount: number; lastError?: string } };
  'sulla-cloud:apple-sign-in-browser': () => { ok: boolean; error?: string; status: { signedIn: boolean; userId: string; activeContractorId: string; phone: string; name: string; contractorCount: number; lastError?: string } };
  'sulla-cloud:logout':                () => { signedIn: boolean; userId: string; activeContractorId: string; phone: string; name: string; contractorCount: number; lastError?: string };
  'sulla-cloud:email-code-availability': () => { available: boolean };
  'sulla-cloud:first-run-session':       () => { sessionInMemory: boolean; masterKeyRetained: boolean; email?: string; oldVaultLocked: boolean };
  'sulla-cloud:account-exists':          (email: string) => { exists: boolean | null; error?: string };
  'sulla-cloud:recovery-key-pending':    () => { recoveryKey: string; storage: { location: string; label: string; checkedAt: string }; madeAt: string } | undefined;
  'sulla-cloud:recovery-key-shown':      () => void;
  'sulla-cloud:email-code-start':      (email: string) => { ok: boolean; error?: string };
  'sulla-cloud:email-code-verify':     (email: string, code: string, name?: string) => { ok: boolean; error?: string; isNewUser?: boolean; needsPassword?: boolean; status: { signedIn: boolean; userId: string; activeContractorId: string; phone: string; name: string; contractorCount: number; lastError?: string } };
  'sulla-cloud:email-continue':        (email: string, password: string, name?: string) => { ok: boolean; error?: string; isNewUser?: boolean; accountExists?: boolean; retryAfter?: number; status: { signedIn: boolean; userId: string; activeContractorId: string; phone: string; name: string; contractorCount: number; lastError?: string } };
  'sulla-settings:wait-for-backends': (payload: { startupId: string; windowKey: string }) => void;
  'vault:view-owned': (ownerId: string) => boolean;
  'vault:view-open': (bounds: Electron.Rectangle, hint?: Record<string, unknown>) => { state: 'opened'; expiresAt: number } | { state: 'cancelled' };
  'vault:view-theme': (ownerId: string, theme: import('@pkg/shared/vaultTheme').VaultTheme) => void;
  'vault:view-bounds': (ownerId: string, bounds: Electron.Rectangle) => void;
  'vault:view-hide': (ownerId: string) => void;
  'sulla-startup:stage': (payload: { startupId: string; windowKey: string; event: string; status: 'start' | 'end' | 'failure'; elapsedMs: number }) => boolean;

  // Settings → Sulla Cloud (see main/cloud/cloudLifecycle.ts). Status shape: CloudConnectionStatus.
  'sulla-cloud-chat:get-link': (conversationId: string) => Record<string, any> | null;
  'sulla-cloud-chat:link': (conversationId: string, title: string, privacyMode: 'encrypted_bodies' | 'metadata_only') => Record<string, any>;
  'sulla-cloud-chat:unlink': (linkId: string, deleteCloudCopy: boolean) => void;
  'sulla-cloud-connection:get-status':        () => Record<string, any>;
  'sulla-cloud-connection:relink-device':     () => import('@pkg/main/devicesCloudApi').DeviceRelinkResult;
  'sulla-cloud-connection:set-preferences':   (patch: Partial<Record<'enabled' | 'usage' | 'memory' | 'conversations' | 'files' | 'vault' | 'remoteAccess', boolean>>) => Record<string, any>;
  'sulla-cloud-connection:enable-recommended': () => Record<string, any>;
  'sulla-remote-access:get-keep-awake':      () => { enabled: boolean; holding: boolean };
  'sulla-remote-access:set-keep-awake':      (enabled: boolean) => { enabled: boolean; holding: boolean };
  'sulla-cloud-connection:revoke-client':     (clientId: string) => Record<string, any>;
  'sulla-cloud-vault:list-held':              () => Array<{ id: string; legacy: boolean; currentPolicy: Record<string, unknown> | null; proposedPolicy: Record<string, unknown> | null }>;
  'sulla-cloud-vault:decide-held':            (recordId: string, decision: 'approve' | 'reject') => boolean;
  'sulla-cloud-memory:list-pending':          () => Array<{ id: string; generation: number | string; record: Record<string, unknown>; source_device_id: string }>;
  'sulla-cloud-memory:decide-pending':        (id: string, decision: 'confirm' | 'reject') => boolean;
  'sulla-cloud-connection:open-devices-page': () => void;
  'sulla-cloud-connection:sync-now':          (kind: 'all' | 'usage' | 'memory' | 'conversations' | 'files' | 'vault') => Record<string, any>;
  'sulla-cloud-connection:delete-cloud-copy': (kind: 'all' | 'usage' | 'memory' | 'conversations' | 'files' | 'vault') => Record<string, any>;

  // Settings → Account → Devices (see main/cloud/devices/devicesPanelIpc.ts).
  'sulla-cloud-devices:list':   () => import('@pkg/main/cloud/devices/devicesPanelIpc').DevicesPanelResult<import('@pkg/main/cloud/devices/DevicesPanelService').CloudDevicesList>;
  'sulla-cloud-devices:rename': (id: string, name: string) => import('@pkg/main/cloud/devices/devicesPanelIpc').DevicesPanelResult<import('@pkg/main/cloud/devices/DevicesPanelService').CloudDeviceView>;
  'sulla-cloud-devices:remove': (id: string) => import('@pkg/main/cloud/devices/devicesPanelIpc').DevicesPanelResult<import('@pkg/main/cloud/devices/DevicesPanelService').CloudDevicesList>;

  /** Desktop relay — pairing + status */
  'desktop-relay:get-status':         () => { pairedUserId: string; connected: boolean; lastError?: string };
  'desktop-relay:set-paired-user-id': (userId: string) => { pairedUserId: string; connected: boolean; lastError?: string };

  /** Claude Code headless test — sends one prompt, captures stream-json events */
  'claude-code:test':    (prompt: string, sessionId?: string) => {
    ok:         boolean;
    error?:     string;
    sessionId?: string;
    events:     number;
    text:       string;
    stderr:     string;
    exitCode:   number | null;
  };

  // #region Model Provider Service (source of truth)
  'model-provider:get-state':              () => { primaryProvider: string; secondaryProvider: string; heartbeatProvider: string; subconsciousProvider: string; activeModelId: string; modelMode: 'local' | 'remote'; secondaryModelId: string; heartbeatModelId: string; subconsciousModelId: string };
  'model-provider:get-providers':          () => { id: string; name: string; connected: boolean; connectionStatus?: 'unknown'; accessMethod?: import('@pkg/shared/providerAccess').ProviderAccessMethod; accessLabel?: string; selectable?: boolean }[];
  'antigravity-login:start':              () => { connected: boolean };
  'antigravity-login:finish':             (code: string) => void;
  'antigravity-login:disconnect':         () => void;
  'antigravity-login:cancel':             () => void;
  'model-provider:get-accounts':           (providerId: string) => { accountId: string; label: string; active: boolean; connected: boolean }[];
  'model-provider:set-active-account':     (providerId: string, accountId: string) => void;
  'model-provider:get-models':             (providerId: string) => { id: string; name: string; description?: string; selectionMode?: import('@pkg/shared/providerAccess').ModelSelectionMode }[];
  'model-provider:select-model':           (providerId: string, modelId: string) => { primaryProvider: string; secondaryProvider: string; heartbeatProvider: string; subconsciousProvider: string; activeModelId: string; modelMode: 'local' | 'remote'; secondaryModelId: string; heartbeatModelId: string; subconsciousModelId: string };
  'model-provider:set-secondary':          (providerId: string) => void;
  'model-provider:set-secondary-model':    (modelId: string) => void;
  'model-provider:set-heartbeat':          (providerId: string) => void;
  'model-provider:set-heartbeat-model':    (modelId: string) => void;
  'model-provider:set-subconscious':       (providerId: string) => void;
  'model-provider:set-subconscious-model': (modelId: string) => void;
  'model-provider:get-provider-config':    (providerId: string) => Record<string, string>;
  'model-provider:update-provider-config': (providerId: string, config: Record<string, string>) => void;
  // #endregion
  'capture-studio:get-sources':            () => { id: string; name: string; thumbnailDataUrl: string }[];
  'capture-studio:check-permissions':      () => Record<string, string>;
  'audio-transcribe':                      (payload: { audio: ArrayBuffer; mimeType: string; diarize?: boolean; model?: string; sessionId?: string }) => { text: string; words?: { text: string; speaker_id?: string; start?: number; end?: number }[] };
  'audio-speak':                           (payload: { text: string; voiceId?: string }) => { audio: ArrayBuffer; mimeType: string };
  'audio-speak-cancel':                    () => void;
  'voice-kokoro-status':                   () => { phase: 'missing' | 'downloading' | 'extracting' | 'ready' | 'error'; progress: number; error?: string; bytes: number };
  'voice-kokoro-download':                 () => boolean;
  'voice-kokoro-warm':                     () => void;
  'voice-kokoro-voices':                   () => { key: string; name: string; accent: string; gender: string }[];
  'integration-get-value':                 (integrationId: string, property: string) => { value: string } | null;
  'integration-accounts':                  (slug: string) => { integration_id: string; account_id: string; label: string; active: boolean; connected: boolean; connected_at?: Date }[];
  'desktop-session-start':                 (payload?: { callerName?: string }) => { sessionId: string | null; callId?: string; error?: string };
  'desktop-session-end':                   (sessionId: string) => { ok: boolean };
  'gateway-listener-start':                () => { ok: boolean };
  'gateway-listener-stop':                 () => { ok: boolean };
  'gateway-listener-status':               () => { lobbyConnected: boolean; audioConnected: boolean; sessionId: string | null; callId: string | null; error: string | null };
  'gateway-audio-start':                   (payload?: { callerName?: string; channels?: Record<string, { label: string; source: string }> }) => { sessionId: string | null; callId: string | null; error: string | null };
  'gateway-audio-stop':                    () => { ok: boolean };
  'gateway-audio-send':                    (payload: { audio: ArrayBuffer; channel?: number }) => { ok: boolean };
  'gateway-transcript-subscribe':          () => { ok: boolean };
  'gateway-transcript-unsubscribe':        () => { ok: boolean };
  'audio-driver-connect':                  () => { ok: boolean; alreadyConnected?: boolean; error?: string };
  'audio-driver-disconnect':               () => { ok: boolean; error?: string };
  'audio-driver-status':                   () => { connected: boolean; installed: boolean; socketExists: boolean };
  'audio-driver:start-mic':                (serviceId?: string, formats?: string[]) => { ok: boolean; error?: string; micRunning: boolean; speakerRunning: boolean; running: boolean };
  'audio-driver:stop-mic':                 (serviceId?: string) => { ok: boolean; micRunning: boolean; speakerRunning: boolean; running: boolean };
  'audio-driver:start-speaker':            (serviceId?: string) => { ok: boolean; micRunning: boolean; speakerRunning: boolean; running: boolean };
  'audio-driver:stop-speaker':             (serviceId?: string) => { ok: boolean; micRunning: boolean; speakerRunning: boolean; running: boolean };
  'audio-driver:get-speaker-socket-path':  () => string | null;
  'audio-driver:transcribe-start':         (opts: { mode: 'conversation' | 'secretary'; language?: string; model?: string; profileId?: string; sessionId?: string; manualTurn?: boolean }) => { ok: boolean; provider: 'whisper' | 'grok' };
  'audio-driver:transcribe-stop':          () => { ok: boolean };
  'secretary-mode:save-notes':             (payload: { fileName: string; markdown: string; path?: string | null; conversationId?: string }) => { ok: boolean; path?: string; error?: string };
  'secretary-mode:reveal-notes':           (notesPath: string) => { ok: boolean };
  // #endregion

  // #region Filesystem
  'files-ui:status':        () => import('@pkg/main/sullaFilesWatcher').SullaFilesStatus;
  'files-ui:watch': (collectionId:string) => void;
  'files-ui:native-runtime': () => import('@pkg/utils/sullaFilesNativeSource').SullaFilesNativeRuntimeStatus;
  'files-ui:set-paused':    (paused: boolean) => import('@pkg/main/sullaFilesWatcher').SullaFilesStatus;
  'files-ui:capabilities':  () => {
    orgSharing: boolean;
    publicLinks: boolean;
    onlineOnly: boolean;
    keepOnComputer: boolean;
    authenticatedRemote: boolean;
    verifiedRecovery: boolean;
    onlineOnlyReason: string;
  };
  'files-ui:residency-status': (input: { fileId: string }) => { desiredState: 'local' | 'online-only'; state: string; lastError: string | null };
  'files-ui:set-residency': (input: { fileId: string; desiredState: 'local' | 'online-only' }) => void;
  'files-ui:recent-references': (limit?: number) => SullaFileReference[];
  'files-ui:pick-reference': () => import('@pkg/main/sullaFilesChatImport').ChatFilesReference[] | import('@pkg/main/sullaFilesChatImport').PartialChatFilesImport;
  'files-ui:chat-inventory': (input: { runIds: string[]; threadId: string }) => { files: SullaFileReference[]; error?: string };
  'files-ui:reference-content': (input: { fileId: string; versionId?: string }) => { mime: string; data: Uint8Array };
  'files-ui:capture-screenshot': (mode?: import('@pkg/main/sullaFilesCapture').ScreenshotMode) => { reference: SullaFileReference };
  'files-ui:toggle-recording': (input: { mic: boolean; camera: boolean }) => { recording: boolean; setup?: boolean; capture?: import('@pkg/main/sullaFilesCapture').CaptureResult; error?: string };
  'files-ui:create-link': (input: import('@pkg/main/sullaFilesLinkService').CreateShareInput) => import('@pkg/main/sullaFilesLinkService').ShareLink;
  'files-ui:create-org-collection': (input: { orgId?: string; orgName?: string; name: string }) => { collectionId: string; path: string };
  'files-ui:list-links': () => import('@pkg/main/sullaFilesLinkService').ShareLink[];
  'files-ui:revoke-link': (id: string) => void;
  'files-ui:update-link': (input: { id: string; options: Partial<import('@pkg/main/sullaFilesLinkService').CreateShareInput> }) => import('@pkg/main/sullaFilesLinkService').ShareLink;
  'files-ui:set-link-keep': (input: { id: string; enabled: boolean }) => import('@pkg/main/sullaFilesLinkService').ShareLink;
  'files-ui:restore-link': (input: { id: string; password?: string }) => import('@pkg/main/sullaFilesLinkService').ShareLink;
  'files-ui:link-activity': (id?: string) => { id: string; action: 'created' | 'viewed' | 'downloaded' | 'updated' | 'revoked'; occurredAt: string; detail?: string }[];
  'files-ui:open-folder':   () => void;
  'files-ui:open-file':     (input: { fileId: string; versionId?: string }) => void;
  'files-ui:open-default':  (input: { fileId: string; versionId?: string }) => void;
  'files-ui:open-with':     (input: { fileId: string; versionId?: string; application?: string }) => { application?:string; recentApplications:string[] };
  'files-ui:recent-apps':   (input: { name:string }) => string[];
  'files-ui:reveal-file':   (input: { fileId: string; versionId?: string }) => import('@pkg/sulla-desktop/pages/files/types').FilesRevealResult;
  'files-ui:download-file': (input: { fileId: string; versionId?: string; name: string }) => boolean;
  'files-ui:download-files': (items: { fileId: string; versionId?: string; name: string }[]) => { count: number; error?: string };
  'files-ui:media-url':     (input: { fileId: string; versionId?: string }) => string;
  'files:preview:open': (input:{collectionId:string;fileId?:string;path?:string}) => {token:string;url:string};
  'files:preview:revoke': (input:{token:string}) => void;
  'files-ui:pick-upload':   (input?: string | { collectionId?: string; destination?: string }) => number;
  'files-ui:pick-upload-references': () => import('@pkg/main/sullaFilesChatImport').ChatFilesReference[] | import('@pkg/main/sullaFilesChatImport').PartialChatFilesImport;
  'files-ui:upload-paths': (input: { paths: string[]; destination?: string; collectionId?: string }) => number;
  'files-ui:import-path-references': (input: { paths: string[] }) => import('@pkg/main/sullaFilesChatImport').ChatFilesReference[] | import('@pkg/main/sullaFilesChatImport').PartialChatFilesImport;
  'files-ui:create-folder': (input: string | { collectionId?: string; path: string }) => void;
  'files-ui:update-folder-description': (input:{folderId:string;expectedRevision:string;description:string;namingHint?:string}) => void;
  'files-ui:set-collection-cloud-sync': (input:{collectionId:string;enabled:boolean}) => void;
  'files-ui:cloud-backup-status': () => import('@pkg/main/cloud/filesSyncV1/containerClient').FilesSyncStatus;
  'files-ui:set-cloud-backup': (input:{collectionId:string;enabled:boolean}) => import('@pkg/main/cloud/filesSyncV1/containerClient').FilesSyncStatus;
  'files-ui:delete-cloud-backup': (input:{collectionId:string}) => import('@pkg/main/cloud/filesSyncV1/containerClient').FilesSyncStatus;
  'files-ui:cloud-collections': () => import('@pkg/main/cloud/filesSyncV1/containerClient').CloudFilesCollection[];
  'files-ui:restore-cloud-collection': (input:{collectionId:string;name:string}) => {restored:true;collectionId:string};
  'files-ui:restore-all-cloud-collections': () => import('@pkg/main/cloud/filesSyncV1/containerClient').CloudRestoreAllResult;
  'files-ui:delete-folder': (input: { collectionId: string; path: string }) => void;
  'files-preferences:list-roots': () => import('@pkg/main/sullaFilesRootRegistry').SullaFilesRootView[];
  'files-preferences:add-root': () => import('@pkg/main/sullaFilesRootRegistry').SullaFilesRootView | undefined;
  'files-preferences:update-root': (input: { id: string; syncMode?: 'local' | 'server'; paused?: boolean; exclusions?: string[] }) => import('@pkg/main/sullaFilesRootRegistry').SullaFilesRootView;
  'files-preferences:remove-root': (id: string) => void;
  'files-preferences:file-provider-status': () => import('@pkg/main/sullaFileProvider').FileProviderStatus;
  'files-preferences:set-file-provider': (input: { enabled: boolean }) => import('@pkg/main/sullaFileProvider').FileProviderStatus;
  'files-ui:list-roots': () => import('@pkg/main/sullaFilesRootRegistry').SullaFilesRootView[];
  'files-ui:add-root': () => import('@pkg/main/sullaFilesRootRegistry').SullaFilesRootView | undefined;
  'files-ui:remove-root': (id: string) => void;
  'files-backups:list': () => { destinations:unknown[]; retention:{hourly:number;daily:number;weekly:number} };
  'files-backups:add': (input:{kind:'local'|'nas'|'s3';label:string;config:Record<string,unknown>}) => unknown;
  'files-backups:run': (id:string) => { runId:string };
  'files-backups:remove': (id:string) => void;
  'files-storage-cleanup:inventory': () => import('@pkg/main/storageCleanup/StorageCleanupService').StorageCleanupInventory;
  'files-storage-cleanup:prepared-plan': () => import('@pkg/main/storageCleanup/StorageCleanupService').StorageCleanupPlan | undefined;
  'files-storage-cleanup:plan': (input:{ targetIds:string[] }) => import('@pkg/main/storageCleanup/StorageCleanupService').StorageCleanupPlan;
  'files-storage-cleanup:confirm': (input:{ planId:string }) => import('@pkg/main/storageCleanup/StorageCleanupService').StorageCleanupReceipt;
  'agent-container-prune:status': () => import('@pkg/main/agentContainerPrune/AgentContainerPruneTypes').AgentContainerPruneStatus;
  'training-logs:choose-folder': () => string | undefined;
  'training-logs:folder-status': (directory?: string) => import('@pkg/agent/services/TrainingLogsFolderStatus').TrainingLogsFolderReport;
  'storage-retention:maintenance-status': () => import('@pkg/main/vmStorageRetention/VmStorageRetentionService').VmStorageMaintenanceStatus;
  'storage-retention:maintenance-update': (patch: Record<string, boolean | number>) => import('@pkg/main/vmStorageRetention/VmStorageRetentionService').VmStorageMaintenanceUpdateResult;
  'storage-retention:maintenance-run': (options?: { dryRun?: boolean }) => import('@pkg/main/vmStorageRetention/VmStorageRetentionTypes').VmStorageRetentionPassResult;
  'sulla-files:collections':     () => any[];
  'sulla-files:folders': (input: { collectionId:string; details?:boolean }) => (string | import('@pkg/sulla-desktop/pages/files/types').FilesFolderState)[];
  'sulla-files:operation-capabilities': (input: { collectionId:string }) => {
    enabled:boolean;
    reason?:string;
    folderReceipts?:boolean;
    nativeFolderReceipts?:boolean;
    folderCollisionPolicies?:('replace' | 'keep-both' | 'skip')[];
    crossCollectionOperations?:'all-authorized' | 'stored-authorized' | 'unavailable';
  };
  'sulla-files:folder-operation-state': (input: { collectionId:string; path:string }) => import('@pkg/sulla-desktop/pages/files/types').FilesFolderSourceSnapshot;
  'sulla-files:operation-submit': (input: import('@pkg/sulla-desktop/pages/files/types').FilesOperationRequest) => import('@pkg/sulla-desktop/pages/files/types').FilesOperationReceipt;
  'sulla-files:operation-status': (input: { operationId:string }) => import('@pkg/sulla-desktop/pages/files/types').FilesOperationReceipt;
  'sulla-files:operation-cancel': (input: { operationId:string }) => import('@pkg/sulla-desktop/pages/files/types').FilesOperationReceipt;
  'sulla-files:operation-retry': (input: { operationId:string; request:import('@pkg/sulla-desktop/pages/files/types').FilesOperationRetry }) => import('@pkg/sulla-desktop/pages/files/types').FilesOperationReceipt;
  'sulla-files:operation-undo': (input: { operationId:string }) => import('@pkg/sulla-desktop/pages/files/types').FilesOperationReceipt;
  'sulla-files:list':            (input: { collectionId: string; path?: string; trash?: boolean }) => any[];
  'sulla-files:list-page':       (input: { collectionId: string; path?: string; trash?: boolean; cursor?: string; children?: boolean }) => { files: any[]; nextCursor: string | null; hasMore: boolean };
  'sulla-files:recent':          (input: { collectionId: string; limit?: number; createdByType?: string }) => any[];
  'sulla-files:stats':           (input: { collectionId: string }) => any;
  'sulla-files:folder-summary':  (input: { collectionId: string; path?: string }) => any[];
  'sulla-files:create-empty-file': (input: { collectionId: string; path: string }) => any;
  'sulla-files:search':          (input: { query: string; collectionId?: string }) => { results:{ id:string }[]; coverage:{ total:number; pending:number; indexing:number; indexed:number; partial?:number; unsupported:number; failed:number; complete:boolean } };
  'sulla-files:reindex':         (input: { fileId: string }) => { accepted:boolean };
  'sulla-files:stars':           (input: { collectionId: string }) => { fileId?: string; folderPath?: string }[];
  'sulla-files:set-star':        (input: { starred: boolean; collectionId: string; fileId?: string; folderPath?: string }) => void;
  'sulla-files:operate':         (input: { action: 'move' | 'copy'; collectionId: string; items: { fileId?: string; folderPath?: string; targetPath: string }[] }) => void;
  'sulla-files:metadata':        (input: { fileId: string }) => any;
  'sulla-files:preview-read':    (input: { fileId: string; requestId: string }) => import('@pkg/main/SullaFilesIpcPreviewReadService').SullaFilesPreviewReadResult;
  'sulla-files:preview-read-cancel': (input: { requestId: string }) => { cancelled: boolean };
  'sulla-files:live-join': (input:{fileId:string}) => import('@pkg/pages/files/liveTypes').FilesLiveJoin | {error:string};
  'sulla-files:live-start': (input:{peerId:string}) => {error?:string};
  'sulla-files:live-sync': (input:{peerId:string;message:string}) => {message?:string|null;error?:string};
  'sulla-files:live-leave': (input:{peerId:string}) => {error?:string};
  'sulla-files:preview':         (input: { fileId: string; versionId?: string; thumbnail?: boolean }) => { mime: string; data: Uint8Array };
  'sulla-files:spreadsheet-save-bytes': (input: { fileId:string; collectionId:string; path:string; mime?:string; baseVersionId:string; message?:string; data:Uint8Array }) => { version:string } | { conflict:{ currentVersion:string | null } };
  'sulla-files:spreadsheet-watch-start': (input: { watchId:string; fileId:string; collectionId:string; path:string; baseVersionId:string }) => { watchId:string };
  'sulla-files:spreadsheet-watch-stop': (input: { watchId:string }) => { stopped:boolean };
  'sheetdb:page:open': (input:{previewToken:string}) => {bridgeToken:string};
  'sheetdb:page:request': (input:{bridgeToken:string;operation:string;payload:Record<string,unknown>}) => unknown;
  'sheetdb:page:close': (input:{bridgeToken:string}) => {closed:boolean};
  'files-ui:publish-sheet-page': (input: import('@pkg/pages/files/sheet-pages/share/SheetDbPageShareTypes').SheetDbPublicPageRequest) => import('@pkg/pages/files/sheet-pages/share/SheetDbPageShareTypes').SheetDbPublicPageReceipt;
  'files-ui:revoke-sheet-page': (input: { collectionId: string; grant: import('@pkg/shared/spreadsheet/database/SheetDatabaseContracts').SheetDbPageGrant }) => void;
  'sulla-files:save-content':    (input: { fileId: string; baseVersionId: string; content: string }) => import('@pkg/sulla-desktop/pages/files/types').FilesSaveSuccess | { conflict: import('@pkg/sulla-desktop/pages/files/types').FilesSaveConflict };
  'sulla-files:history':         (input: { fileId: string }) => any[];
  'sulla-files:restore-version': (input: { fileId: string; versionId: string; expectedVersionId?: string }) => { ok: boolean; versionId: string };
  'sulla-files:lifecycle': (input: { fileId: string; settings: import('@pkg/sulla-desktop/pages/files/types').FilesVersioningSettings }) => void;
  'sulla-files:checkout': (input: { fileId: string; force?: boolean }) => void;
  'sulla-files:checkin': (input: { fileId: string; versionId: string; kind: 'major' | 'minor'; comment: string; publish: boolean }) => void;
  'sulla-files:publish': (input: { fileId: string; versionId: string; expectedDraftVersionId?: string | null; comment?: string }) => void;
  'sulla-files:retention': (input: { fileId: string; policy: import('@pkg/sulla-desktop/pages/files/types').FilesRetentionPolicy }) => void;
  'sulla-files:record-lock': (input: { fileId: string; status: 'ordinary' | 'policy' }) => void;
  'sulla-files:record-unlock': (input: { fileId: string }) => void;
  'sulla-files:disposal-review': (input: { fileId: string; decision: 'approve' | 'reject' | 'extend'; extendedUntil?: string }) => void;
  'sulla-files:trash-list':      (input: { collectionId: string }) => import('@pkg/sulla-desktop/pages/files/types').FilesTrashItem[];
  'sulla-files:trash':           (input: { fileId: string }) => void;
  'sulla-files:trash-restore':   (input: { id:string; kind:import('@pkg/sulla-desktop/pages/files/types').FilesTrashItem['kind']; expectedRevision:string; currentTombstone:{ id:string; receiptId?:string } }) => import('@pkg/sulla-desktop/pages/files/types').FilesTrashRestoreResult;
  'sulla-files:trash-purge':     (input: { id:string; kind?:'folder'; expectedRevision:string; currentTombstone:{ id:string; kind?:'receipt'; receiptId?:string }; invalidateUndo?:true }) => import('@pkg/sulla-desktop/pages/files/types').FilesTrashPurgeResult;
  'sulla-files:upload':          (input: { collectionId: string; path: string; mime?: string; baseVersionId?: string; data: Uint8Array }) => any;
  'sulla-files:shares':          (input: { collectionId: string }) => any[];
  'sulla-files:share':           (input: { collectionId: string; folderPath: string; principalType: 'user' | 'group'; principalId: string; role: 'view' | 'edit' }) => any;
  'sulla-files:unshare':         (input: { collectionId: string; folderPath: string; principalType: 'user' | 'group'; principalId: string }) => void;
  'sulla-files:file-shares':     (input: { fileId: string }) => { ownerId?: string; direct: any[]; inherited: any[] };
  'sulla-files:share-file':      (input: { fileId: string; principalType: 'user' | 'group'; principalId: string; role: 'view' | 'edit' }) => any;
  'sulla-files:update-file-share': (input: { fileId: string; shareId: string; role: 'view' | 'edit' }) => any;
  'sulla-files:unshare-file':    (input: { fileId: string; shareId: string }) => void;
  'sulla-files:members':         (input: { orgId: string }) => { members: any[]; groups: any[] };
  'sulla-files:keep':            (input: { fileId: string; collectionId: string; path?: string }) => any;
  'sulla-files:keep-conflict-copies': (input: { fileId: string; currentVersionId: string; sourceFileId: string; sourceVersionId: string }) => any;
  'files-experiment:pick-native-source': () => { handle:string; operationId:string; sourceRevision:string; contentHash:string; fileId:string; versionId:string; path:string } | undefined;
  'files-experiment:list-native-sources': () => { fileId: string; name: string; state: string; lastError?: string; recovery: Record<string, unknown> }[];
  'files-experiment:recover-native-source': (fileId: string) => { fileId: string; versionId: string } | undefined;
  'files-experiment:revoke-native-source': (handle:string) => void;
  'files-experiment:publish-native-source': (input:{ handle:string; sourceRevision:string; fileId:string; versionId:string }) => { operationId:string; sourceRevision:string; contentHash:string };

  // #region Files App Bridge
  'files-app:chat-history':      (request: FilesAppChatHistoryRequest) => FilesAppResult<FilesAppChatHistoryResponse>;
  'files-app:chat-send':         (request: FilesAppChatSendRequest) => FilesAppResult<FilesAppChatSendResponse>;
  'files-app:chat-stop':         (request: FilesAppChatStopRequest) => FilesAppResult<FilesAppChatStopResponse>;
  'files-app:close-session':     (request: FilesAppCloseSessionRequest) => FilesAppResult<FilesAppCloseSessionResponse>;
  'files-app:files-list':        (request: FilesAppListRequest) => FilesAppResult<FilesAppListResponse>;
  'files-app:files-read':        (request: FilesAppReadRequest) => FilesAppResult<FilesAppReadResponse>;
  'files-app:files-watch-start': (request: FilesAppWatchRequest) => FilesAppResult<FilesAppWatchResponse>;
  'files-app:files-watch-stop':  (request: FilesAppWatchRequest) => FilesAppResult<FilesAppWatchResponse>;
  'files-app:files-write':       (request: FilesAppWriteRequest) => FilesAppResult<FilesAppWriteResponse>;
  'files-app:inspect':           (request: FilesAppInspectRequest) => FilesAppResult<FilesAppInspectResult>;
  'files-app:open-session':      (request: FilesAppOpenSessionRequest) => FilesAppResult<FilesAppSessionInfo>;
  // #endregion

  'filesystem-get-root':        () => string;
  'filesystem-get-git-changes': (path: string) => Promise<{ status: string, file: string }[]>;

  // Git source control
  'git-discover-repos':            (dirPath: string) => { root: string; name: string }[];
  'git-branch':                    (dirPath: string) => string;
  'git-list-branches':             (dirPath: string) => { name: string; current: boolean; remote: boolean }[];
  'git-checkout-branch':           (dirPath: string, branchName: string) => { success: boolean; error: string };
  'git-create-branch':             (dirPath: string, branchName: string) => { success: boolean; error: string };
  'git-status-full':               (dirPath: string) => { index: string; worktree: string; file: string }[];
  'git-stage':                     (dirPath: string, files: string[]) => boolean;
  'git-unstage':                   (dirPath: string, files: string[]) => boolean;
  'git-diff':                      (dirPath: string, file: string, staged: boolean) => string;
  'git-show-head':                 (dirPath: string, file: string) => string;
  'git-show-staged':               (dirPath: string, file: string) => string;
  'agents-list':                   () => { id: string; name: string; description: string; type: string; templateId: string; path: string }[];
  'agents:list':                   () => import('@pkg/main/agentsIpc').AgentsListResponse;
  'agents:result-tracking':          (ownerThread: string) => import('@pkg/shared/agentResults/AgentResultCard').ResultActivityRecord[];
  'agents:trace-history':         (parentThreadId: string, jobId: string, taskIndex: number) => import('@pkg/agent/app/Services/AgentTraceHistory').AgentTraceHistoryData | null;
  'agents:state-snapshot':         () => import('@pkg/shared/agentState/AgentStateSnapshot').AgentStateSnapshot;
  'agents:message-job':            (jobId: string, taskIndex: number, message: string) => import('@pkg/shared/agentState/AgentStateSnapshot').AgentActionResult;
  'agents:stop-job':               (jobId: string) => import('@pkg/shared/agentState/AgentStateSnapshot').AgentActionResult;
  'agents:conversations':          (channel: string, limit?: number, offset?: number) => import('@pkg/main/agentsIpc').AgentConversationSummary[];
  'agents:conversation':           (id: string) => import('@pkg/main/agentsIpc').AgentConversationDetail | null;
  'agent-definitions:list':        (options?: import('@pkg/main/agentsIpc').AgentDefinitionsListOptions) => import('@pkg/main/agentsIpc').AgentDefinitionResponse[] | import('@pkg/shared/teamDirectory').TeamDirectoryEntry[];
  'agent-definitions:create':      (input: import('@pkg/shared/agentEditor').AgentEditorCreateRequest) => import('@pkg/shared/agentEditor').AgentEditorCreateResponse;
  'agent-definitions:update':      (id: string, patch: import('@pkg/shared/agentEditor').AgentEditorPatch) => import('@pkg/agent/database/models/AgentDefinitionModel').AgentDefinition | null;
  'agent-definitions:delete':      (id: string) => boolean;
  'agent-definitions:export':      (slug: string, options?: { includeModelTiers?: boolean }) => import('@pkg/agent/services/AgentDefinitionService').AgentMarketplaceManifest;
  'agent-definitions:import':      (manifest: import('@pkg/agent/services/AgentDefinitionService').AgentMarketplaceManifest, options?: { includeModelTiers?: boolean }) => import('@pkg/agent/database/models/AgentDefinitionModel').AgentDefinition;
  'agent-definitions:publish-check': (slug: string) => { secret: string | null; warnings: string[] } | { error: string };
  'agent-definitions:publish':     (slug: string) => import('@pkg/main/marketplace/publish').PublishResult | { error: string };
  // Model routing (Preferences → AI models); contract in agent/languagemodels/modelRoutingTypes.ts.
  'model-routing:cli-check': () => import('@pkg/backend/providerCliUpdates').ProviderCliVersion[];
  'model-routing:cli-update': (input: { provider: string; version: string }) => import('@pkg/backend/providerCliUpdates').ProviderCliVersion[];
  'model-defaults:get': () => import('@pkg/agent/languagemodels/modelDefaultsTypes').ModelDefaultsState;
  'model-defaults:set': (patch: Partial<import('@pkg/agent/languagemodels/modelDefaultsTypes').ModelDefaults>) => import('@pkg/agent/languagemodels/modelDefaultsTypes').ModelDefaultsState;
  'model-defaults:reset': () => import('@pkg/agent/languagemodels/modelDefaultsTypes').ModelDefaultsState;
  'model-routing:preview': (input: import('@pkg/shared/modelLaunchPreview').AgentPreviewRequest) => import('@pkg/shared/modelLaunchPreview').ModelLaunchPreview;
  'model-routing:get':   () => import('@pkg/agent/languagemodels/modelRoutingTypes').ModelRoutingState;
  'model-routing:set':   (patch: Partial<Pick<import('@pkg/agent/languagemodels/modelRoutingTypes').ModelRoutingState, 'agentsList' | 'subconsciousList' | 'classes' | 'followProviderOrder' | 'neverUse'>>) => import('@pkg/agent/languagemodels/modelRoutingTypes').ModelRoutingState;
  'model-routing:reset': (target: { section: 'agents' | 'subconscious' | 'classes'; class?: import('@pkg/agent/languagemodels/modelRoutingTypes').ModelClass }) => import('@pkg/agent/languagemodels/modelRoutingTypes').ModelRoutingState;
  'agents-get-prompt-templates':   () => { soul: string; environment: string };
  'agents-delete':                 (agentId: string) => boolean;
  'agents-get-template-variables': () => { key: string; label: string; preview: string }[];
  'tools-list-by-category':        () => { category: string; description: string; tools: { name: string; description: string; operationTypes: string[] }[] }[];
  'tools-get-schema':              (toolName: string) => Record<string, any> | null;

  // Workflow CRUD
  'workflow-list':          () => { id: string; name: string; updatedAt: string; status: import('@pkg/pages/editor/workflow/types').WorkflowStatus }[];
  'workflow-get':           (workflowId: string) => any;
  'workflow-save':          (workflow: any, options?: { skipHistory?: boolean }) => boolean;
  'workflow-delete':        (workflowId: string) => boolean;
  'workflow-duplicate':     (workflowId: string) => { id: string; name: string };
  'workflow-move':          (workflowId: string, targetStatus: import('@pkg/pages/editor/workflow/types').WorkflowStatus) => { success: boolean; newStatus: import('@pkg/pages/editor/workflow/types').WorkflowStatus };
  'workflow-watch-start':   () => boolean;
  'workflow-watch-stop':    () => boolean;
  'workflow-check-updated': (workflowId: string, editorUpdatedAt: string) => { changed: boolean; diskUpdatedAt: string };

  // DB-backed workflow reads (Phase 1 verification path for the Postgres cutover)
  'workflow-db-list':     (options?: { strict?: boolean }) => { id: string; name: string; description: string | null; status: import('@pkg/pages/editor/workflow/types').WorkflowStatus; updatedAt: string; nodeCount: number }[];
  'workflow-db-get':      (workflowId: string, options?: { strict?: boolean }) => any;
  'workflow-history-get': (workflowId: string, limit?: number) => { id: number; workflowId: string; changedBy: string | null; changeReason: string | null; createdAt: string; definitionBefore: unknown; definitionAfter: unknown }[];
  'workflow-run-summaries': () => import('@pkg/main/workflowRunSummaries').WorkflowRunSummaries;
  'workflow-run-detail':    (executionId: string) => import('@pkg/main/workflowRunSummaries').WorkflowRunDetail | null;

  'usage:summary': (options?: { hours?: number; profileId?: string }) => import('@pkg/agent/usage/providerUsage').UsageSummary;
  'usage:insights': (options?: { hours?: number; profileId?: string }) => import('@pkg/agent/usage/providerUsage').TokenInsights;
  'usage:agent-thread-summary': (threadId: string) => import('@pkg/shared/agentThreadTokenUsage').AgentThreadTokenUsageSummary;

  // Approval gate — renderer resolves a pending user-approval request
  // that a backend tool parked via ApprovalService.
  'decisions:conversation': (conversationId: string, before?: { at: number; id: string }) => import('@pkg/shared/decisions').DecisionRecord[];
  'decisions:transcript': (conversationId: string, ids: string[]) => import('@pkg/shared/decisions').DecisionRecord[];
  'decisions:transcript-history': (conversationId: string) => import('@pkg/shared/decisions').DecisionRecord[];
  'decisions:dismiss':      (id: string, conversationId: string) => { settled: boolean };
  'decisions:list': () => import('@pkg/shared/decisions').DecisionRecord[];
  'teams:write-draft': (input: import('@pkg/shared/teamsEdit').TeamsDraftWrite) => import('@pkg/shared/teamsEdit').TeamsDraftReceipt;
  'decisions:request-publish-batch': (items: import('@pkg/shared/publishBatch').PublishBatchSelection[]) => { decisionId: string; status: import('@pkg/shared/decisions').DecisionRecord['status'] };
  'decisions:retry-publish-batch': (id: string) => void;
  'decisions:resolve': (response: import('@pkg/shared/decisions').DecisionResponse) => { settled: boolean; conversationId?: string; reason?: string; late?: boolean; closed?: boolean };
  'decisions:policies': () => { name: string; category: string; description: string; required: boolean }[];
  'decisions:set-policy':   (name: string, required: boolean) => { saved: boolean };
  'approval:resolve': (payload: {
    approvalId: string;
    decision:   'approved' | 'denied';
    note?:      string;
  }) => { settled: boolean; conversationId?: string; reason?: string; late?: boolean; closed?: boolean };

  // Question gate — renderer resolves a pending user-question request that a
  // backend tool (in-process ask_user_question or the MCP twin) parked via
  // ApprovalService.parkQuestion.
  'question:resolve': (payload: {
    questionId: string;
    answers:    { question: string; selected: string[] }[];
  }) => { settled: boolean; conversationId?: string; reason?: string; late?: boolean; closed?: boolean };

  // User-defined function catalog (scanned from ~/sulla/functions/<slug>/function.yaml)
  'functions-list': () => {
    slug:         string;
    name:         string;
    description:  string;
    runtime:      'python' | 'shell' | 'node';
    inputs:       Record<string, Record<string, unknown>>;
    outputs:      Record<string, Record<string, unknown>>;
    integrations: {
      slug: string;
      env:  Record<string, string>;
    }[];
  }[];

  // Routine template registry (scanned from ~/sulla/routines/<slug>/routine.yaml)
  'routines-template-list':        () => {
    slug:                  string;
    id:                    string;
    name:                  string;
    description:           string;
    version:               string;
    nodeCount:             number;
    edgeCount:             number;
    triggerTypes:          string[];
    updatedAt:             string;
    hasAgentMd?:           boolean;
    summary?:              string;
    requiredIntegrations?: string[];
    requiredFunctions?:    string[];
  }[];
  'routines-template-instantiate':   (slug: string) => { id: string; name: string };
  'routines-create-blank':           () => { id: string; name: string };
  'routines-execute':                (workflowId: string, triggerPayload?: string, options?: { startNodeId?: string; resumeExecutionId?: string }) => { executionId: string; workflowId: string };
  'routines-abort':                  (executionId: string) => { aborted: boolean; reason?: string };
  'routines-export':                 (workflowId: string) => { path: string } | { canceled: true } | { error: string };
  'routines-export-template':        (slug: string) => { path: string } | { canceled: true } | { error: string };
  'routines-import':                 () => { slug: string; id: string; name: string } | { canceled: true } | { error: string };
  'routines-publish-to-marketplace': (workflowId: string) =>
    | { templateId: string; slug: string; name: string; status: string; bundleSize: number }
    | { needs_auth: true }
    | { error: string };

  // #region Bundles (cross-kind marketplace install + publish)
  // Install: fetch manifest + zip from the marketplace, extract into the
  // kind's install target, and (for recipes) run the existing extension
  // install pipeline against local assets. Does NOT auto-start recipes —
  // the user clicks Launch separately from the library UI.
  'bundles-install-from-marketplace': (templateId: string, opts?: { overwrite?: boolean; replaces?: string }) => {
    kind:              MarketplaceKind;
    slug:              string;
    path:              string;
    name:              string;
    version:           string;
    alreadyInstalled?: boolean;
    previousVersion?:  string;
    updated?:          boolean;
    warnings?:         string[];
  } | { error: string };
  'marketplace-topics': () => {
    topics: { key: string; label: string; blurb: string; icon: string; grp: 'job' | 'industry'; sort_order: number; active: number; package_count: number }[];
  } | { error: string };

  // Publish: build a sulla/v3 manifest from a local bundle folder, then
  // two-step submit (POST /submit-manifest → PUT /bundle).
  'bundles-publish': (args: {
    kind:         'routine' | 'skill' | 'function' | 'agent' | 'recipe' | 'integration' | 'files';
    slug?:        string;
    extensionId?: string;
    overrides?:   {
      name?:         string;
      description?:  string;
      version?:      string;
      tags?:         string[];
      targetPath?:   string;
      sourcePath?:   string;
      collectionId?: string;
      seedOnly?:     readonly string[];
      exclude?:      readonly string[];
    };
  }) => {
    templateId:    string;
    slug:          string;
    bundle_status: 'uploaded';
    bundle_size:   number;
    status:        'pending' | 'approved';
    warnings?:     string[];
  } | { error: string };

  // Bulk publisher — iterates a directory of sibling bundle folders
  // (e.g. `sulla-recipes/recipes/`) and publishes each. Continues on
  // individual errors; per-folder results + summary counts come back.
  'bundles-publish-bulk-from-dir': (args: {
    sourceDir: string;
    kind:      'routine' | 'skill' | 'function' | 'agent' | 'recipe' | 'integration' | 'files';
    filter?:   string[];
    dryRun?:   boolean;
  }) => {
    results: {
      slug:        string;
      status:      'ok' | 'skipped' | 'error';
      templateId?: string;
      message?:    string;
    }[];
    summary: { ok: number; error: number; total: number };
  } | { error: string };
  // #endregion

  // Marketplace (Cloudflare workers, sulla/v3 manifest+bundle).
  // Reads are public (JWT attached when signed in); my-submissions and
  // takedown need a session. `{ error }` comes back on network failure or
  // a non-2xx response.
  'marketplace-browse':  (opts?: {
    kind?:     MarketplaceKind;
    kinds?:    MarketplaceKind[];
    q?:        string;
    category?: string;
    sort?:  'popular' | 'newest' | 'featured';
    page?:  number;
    limit?: number;
  }) => {
    templates: MarketplaceBrowseRow[];
    total:     number;
    page:      number;
    limit:     number;
  } | { error: string };
  'marketplace-detail':  (id: string) => {
    template: MarketplaceBrowseRow & {
      manifest:      Record<string, unknown>;
      filesSummary?: FilesSummary | null;
      files?:        FilesSummary | null;
    };
  } | { error: string };
  'marketplace-checkout': (id: string) => { url: string; sessionId: string } | { error: string };
  'marketplace-entitlements': () => { entitlements: { template_id?: string; templateId?: string }[] } | { error: string };
  'marketplace-install': (id: string, opts?: { overwrite?: boolean; replaces?: string }) => {
    kind:              MarketplaceKind;
    slug:              string;
    path:              string;
    name:              string;
    version:           string;
    alreadyInstalled?: boolean;
    localEditKept?:    boolean;
    previousVersion?:  string;
    updated?:          boolean;
    warnings?:         string[];
  } | { error: string };
  'marketplace-install-all': (id: string, opts?: { overwrite?: boolean; replaces?: string }) => {
    kind:              MarketplaceKind;
    slug:              string;
    path:              string;
    name:              string;
    version:           string;
    alreadyInstalled?: boolean;
    localEditKept?:    boolean;
    previousVersion?:  string;
    updated?:          boolean;
    warnings?:         string[];
  } | { error: string };
  'marketplace-resolve': (kind: MarketplaceKind, slug: string) => {
    template: MarketplaceBrowseRow;
  } | { error: string };
  'marketplace-installed': () => {
    installed: {
      templateId: string;
      kind:       MarketplaceKind;
      slug:       string;
      version:    string;
      path:       string;
    }[];
  } | { error: string };
  'marketplace-my-submissions': (opts?: {
    page?:  number;
    limit?: number;
  }) => {
    templates: (MarketplaceBrowseRow & {
      status:        'pending' | 'approved' | 'rejected';
      bundle_status: 'pending' | 'uploaded' | 'missing';
      admin_notes?:  string | null;
      reviewed_at?:  string | null;
    })[];
    total: number;
    page:  number;
    limit: number;
  } | { error: string };
  'marketplace-takedown': (id: string) => {
    success: true;
    action:  'deleted' | 'withdrawn';
  } | { error: string };
  'marketplace-publish-package': (args: {
    slug: string;
    title: string;
    description: string;
    topic?: string;
    version?: string;
    items: { kind: 'agent' | 'skill' | 'routine' | 'function' | 'integration' | 'recipe' | 'files'; slug: string }[];
  }) => {
    templateId: string;
    slug: string;
    bundle_status: 'uploaded';
    bundle_size: number;
    status: 'pending' | 'approved';
  } | { error: string };

  'packages:install': (input: { templateId: string; overwrite?: boolean }) => {
    ok: boolean;
    package: { slug: string; version: string };
    installed: { kind: 'agent' | 'skill' | 'routine' | 'function' | 'integration' | 'recipe' | 'files'; slug: string }[];
    skipped?: { kind: 'agent' | 'skill' | 'routine' | 'function' | 'integration' | 'recipe' | 'files'; slug: string; reason: string }[];
    error?: string;
  };
  'packages:update': (input: { slug: string; templateId?: string; overwrite?: boolean }) => {
    ok: boolean;
    package?: { slug: string; version: string };
    installed?: { kind: 'agent' | 'skill' | 'routine' | 'function' | 'integration' | 'recipe' | 'files'; slug: string }[];
    skipped?: { kind: 'agent' | 'skill' | 'routine' | 'function' | 'integration' | 'recipe' | 'files'; slug: string; reason: string }[];
    error?: string;
  };
  'packages:uninstall': (input: { slug: string; removeData?: boolean }) => {
    ok: boolean;
    removed: { kind: 'agent' | 'skill' | 'routine' | 'function' | 'integration' | 'recipe' | 'files'; slug: string }[];
    error?: string;
  };
  'packages:set-active': (input: { slug: string; active: boolean }) => { ok: boolean; active?: boolean; recipes?: string[]; error?: string };
  'packages:list-installed': () => {
    slug: string;
    version: string;
    name: string;
    title: string;
    icon: string;
    installedAt: string;
    manifest: Record<string, unknown>;
    active: boolean;
    items: { kind: 'agent' | 'skill' | 'routine' | 'function' | 'integration' | 'recipe' | 'files'; slug: string }[];
  }[];

  // Library — reads the local on-disk registries populated by marketplace installs
  // (plus manual folders). Each returns a flat list the Studio → Library tab
  // renders in its corresponding panel.
  'library-list-skills':   () => {
    slug:         string;
    name:         string;
    description:  string;
    category?:    string;
    condition?:   string;
    promptLength: number;
    updatedAt:    string;
  }[];
  // Composer type-ahead: skills, agents, workflows, recipes (never functions).
  'use-case-suggest:query': (text: string, options?: { limit?: number }) => UseCaseSuggestionResponse;
  'library-list-recipes':  () => {
    slug:        string;
    name:        string;
    description: string;
    version:     string;
    image?:      string;
    extension?:  string;
    webPorts?:   number[];
    updatedAt:   string;
  }[];
  'library-list-integrations': () => {
    slug:              string;
    name:              string;
    description:       string;
    version:           string;
    category:          string;
    authType?:         string;
    source:            'database' | 'resources' | 'user';
    bundledFunctions?: number;
    bundledSkills?:    number;
    updatedAt:         string;
  }[];
  /**
   * Uninstall a marketplace-installed integration. Removes the integration
   * directory plus any companion functions/skills declared in `integration.yaml`'s
   * `bundled` block. Refuses builtins. Does NOT touch vault credentials.
   */
  'library-uninstall-integration': (slug: string) => {
    uninstalled:       boolean;
    slug?:             string;
    removedFunctions?: string[];
    removedSkills?:    string[];
    error?:            string;
  };
  /** Reveal a library item on disk in the OS file manager. */
  'library-reveal':        (kind: 'routines' | 'skills' | 'functions' | 'recipes' | 'integrations', slug: string) => { revealed: boolean; path?: string; error?: string };
  /**
   * Build a sulla/v3-shaped `{ template, manifest }` payload for a local
   * library item so the detail drawer can render it with the same component
   * used for marketplace entries. Reads the core doc, README, and file tree
   * directly from disk; does NOT hit the network.
   */
  'library-read-manifest': (
    kind: 'routines' | 'skills' | 'functions' | 'recipes' | 'integrations',
    slug: string,
  ) => {
    template: MarketplaceBrowseRow & { manifest: Record<string, unknown> };
  } | { error: string };

  // ── Drafts (Phase 2) ───────────────────────────────────────
  // Library items can be "forked" into an editable DB row (the draft).
  // Edits live in the draft until the user Publishes, at which point the
  // draft materialises back to ~/sulla/<kind>s/<slug>/ or to the marketplace.
  'library-fork':        (kind: 'skill' | 'function' | 'recipe' | 'integration', slug: string) => { id: string } | { error: string };
  'library-drafts-list':    (kind?: 'skill' | 'function' | 'recipe' | 'integration') => {
    id:         string;
    kind:       'skill' | 'function' | 'recipe' | 'integration';
    slug:       string;
    base_slug:  string | null;
    name:       string;
    updated_at: string;
  }[];
  'library-draft-get':      (id: string) => {
    id:            string;
    kind:          'skill' | 'function' | 'recipe' | 'integration';
    slug:          string;
    base_slug:     string | null;
    manifest_json: Record<string, unknown>;
    files_json:    Record<string, string>;
    created_at:    string;
    updated_at:    string;
  } | { error: string };
  'library-draft-save':     (id: string, patch: {
    slug?:          string;
    manifest_json?: Record<string, unknown>;
    files_json?:    Record<string, string>;
  }) => { ok: true } | { error: string };
  'library-draft-delete': (id: string) => { ok: true } | { error: string };

  // ── Publish (Phase 3) ──────────────────────────────────────
  /** Materialise a draft back to ~/sulla/<kind>s/<targetSlug>/. */
  'library-draft-publish-local':       (id: string, targetSlug?: string) => { path: string; slug: string } | { error: string };
  /** Submit the draft to the marketplace (v3 two-step). */
  'library-draft-publish-marketplace': (id: string) => { templateId: string; bundleStatus: string } | { error: string };
  'routines-list-runs':            (workflowId: string, limit?: number) => {
    executionId:     string;
    workflowId:      string;
    workflowName:    string;
    lastNodeId:      string;
    lastNodeLabel:   string;
    checkpointCount: number;
    startedAt:       string;
    endedAt:         string;
  }[];
  'routines-load-run':             (executionId: string) => {
    executionId:     string;
    workflowId:      string;
    workflowName:    string;
    startedAt:       string;
    endedAt:         string;
    checkpointCount: number;
    nodeOutputs:     Record<string, { nodeId: string; label: string; output: unknown; completedAt: string }>;
    checkpoints:     {
      sequence:    number;
      nodeId:      string;
      nodeLabel:   string;
      nodeSubtype: string;
      nodeOutput:  unknown;
      createdAt:   string;
    }[];
  } | null;

  // Workflow execution
  'workflow-execute':          (workflowId: string, triggerPayload: unknown) => { executionId: string };
  'workflow-execution-status': (executionId: string) => { executionId: string; status: string; startedAt?: string; completedAt?: string; error?: string } | null;
  'workflow-execution-abort':  (executionId: string) => boolean;
  'workflow-execution-resume': (executionId: string, nodeId: string, userData: unknown) => boolean;
  'workflow-active-execution': (workflowId: string) => { executionId: string; workflowId: string; workflowName: string; status: string; startedAt: string } | null;

  // Boot-recovery: non-auto-restart executions that were suspended and are
  // waiting for a user decision. Renderer polls after boot and shows a
  // "resume or start fresh?" prompt. List is cleared server-side on read.
  'sulla-workflow-suspended-executions': () => { executionId: string; workflowId: string; workflowName: string; workflowSlug: string; startedAt: string; autoRestart: boolean }[];

  // Workflow registry dispatch (used by external trigger sources)
  'workflow-dispatch': (triggerType: string, message: string, workflowId?: string) => { executionId: string; workflowId: string; workflowName: string } | null;

  'git-commit':        (dirPath: string, message: string) => boolean;
  'git-pull':          (dirPath: string) => { success: boolean; output: string };
  'git-push':          (dirPath: string) => { success: boolean; output: string };
  'git-fetch':         (dirPath: string) => { success: boolean; output: string };
  'git-stash':         (dirPath: string) => { success: boolean; output: string };
  'git-stash-pop':     (dirPath: string) => { success: boolean; output: string };
  'git-discard-all':   (dirPath: string) => { success: boolean; output: string };
  'git-add-gitignore': (repoRoot: string, pattern: string) => { success: boolean; output: string };

  'filesystem-read-dir':       (dirPath: string) => { name: string; path: string; isDir: boolean; size: number; ext: string }[];
  'filesystem-read-file':      (filePath: string) => string;
  'filesystem-write-file':     (filePath: string, content: string) => void;
  'filesystem-save-dialog':    (defaultName: string, defaultPath?: string) => string | null;
  'filesystem-rename':         (oldPath: string, newName: string) => string;
  'filesystem-delete':         (targetPath: string) => void;
  'filesystem-create-file':    (dirPath: string, fileName: string) => string;
  'filesystem-create-dir':     (dirPath: string, dirName: string) => string;
  'filesystem-copy':           (srcPath: string, destDir: string) => string;
  'filesystem-move':           (srcPath: string, destDir: string) => string;
  'filesystem-reveal':         (targetPath: string) => void;
  'filesystem-open-external':  (targetPath: string) => void;
  'filesystem-open-in-editor': (targetPath: string, line?: number) => void;
  'filesystem-upload':         (destDir: string, fileName: string, base64Data: string) => string;
  // #endregion

  // #region Editor
  'editor-footer-stats': () => { availableBytes: number };
  // #endregion

  // #region System Resources
  'system-resources': () => { totalMemoryGB: number; availableMemoryGB: number; availableDiskGB: number };
  // #endregion

  // #region main/imageEvents
  'images-mounted':     (mounted: boolean) => { imageName: string, tag: string, imageID: string, size: string }[];
  'images-check-state': () => boolean;
  // #endregion

  // #region extensions
  /** Execute the given command and return the results. */
  'extensions/spawn/blocking': (options: import('@pkg/main/extensions/types').SpawnOptions) => import('@pkg/main/extensions/types').SpawnResult;
  // #endregion

  // #region Versions
  'versions/macOs': () => semver.SemVer;
  // #endregion

  // #region Host
  'host/isArm': () => boolean;
  // #endregion

  // #region Docker
  'docker-list-containers': () => { id: string; name: string; image: string; status: string; state: string; ports: string }[];
  // #endregion

  // #region Snapshots
  'show-snapshots-confirm-dialog':  (options: { window: Partial<Electron.MessageBoxOptions>, format: SnapshotDialog }) => any;
  'show-snapshots-blocking-dialog': (options: { window: Partial<Electron.MessageBoxOptions>, format: SnapshotDialog }) => any;
  'snapshot-cancel':                () => void;
  // #endregion

  // #region IPC Message Bus
  'message-bus:connect': (channelId: string) => boolean;
  // #endregion

  // #region Conversation History
  'conversation-history:clear-confirmed': (olderThan?: string) => { success: boolean };
  'conversation-history:list': (options?: { view?: 'active' | 'archived' | 'deleted'; limit?: number; type?: 'chat' | 'browser' | 'workflow' | 'graph' }) => import('@pkg/agent/database/models/ConversationHistoryModel').ConversationHistoryRecord[];
  'conversation-history:update': (id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; deleted?: boolean }) => import('@pkg/agent/database/models/ConversationHistoryModel').ConversationHistoryRecord | null;
  'conversation-history:get-recent': (limit?: number, type?: 'chat' | 'browser' | 'workflow' | 'graph') => {
    id:             string;
    type:           string;
    thread_id?:     string;
    tab_id?:        string;
    title?:         string;
    url?:           string;
    favicon?:       string;
    status:         string;
    message_count:  number;
    created_at:     string;
    last_active_at: string;
    closed_at?:     string;
  }[];
  'conversation-history:search': (query: string, options?: { view?: 'active' | 'archived' | 'deleted'; type?: 'chat' | 'browser' | 'workflow' | 'graph' }) => {
    id:             string;
    type:           string;
    title?:         string;
    url?:           string;
    favicon?:       string;
    status:         string;
    message_count:  number;
    created_at:     string;
    last_active_at: string;
  }[];
  'conversation-history:get-by-date-range': (from: string, to: string) => {
    id:             string;
    type:           string;
    title?:         string;
    url?:           string;
    favicon?:       string;
    status:         string;
    message_count:  number;
    created_at:     string;
    last_active_at: string;
  }[];
  'conversation-history:delete': (id: string) => void;
  // #endregion

  // #region Chat Messages (persistent storage with DB fallback)
  'chat-messages:save':          (id: string, delta: import('@pkg/agent/database/models/ConversationThreadStore').ChatThreadDelta) => { success: boolean; error?: string };
  'chat-messages:load':          (id: string, options?: { full?: boolean }) => { success: boolean; data?: any; page?: { hasMore: boolean; cursor: string | null }; approxBytes?: number; error?: string }; 'chat-messages:tool-payload': (input: { threadId: string; toolRunId: string }) => { success: boolean; data?: unknown; error?: string };
  'chat-messages:load-before':   (input: { threadId: string; cursor?: string; beforeMessageId?: string; limit?: number }) => { success: boolean; data?: any[]; hasMore?: boolean; cursor?: string | null; error?: string };
  'chat-messages:delete':        (id: string) => { success: boolean; error?: string };
  'chat-messages:delete-messages': (input: { threadId: string; messageIds: string[] }) => { success: boolean; error?: string };
  'chat-messages:message-count': (id: string) => { success: boolean; count: number; error?: string };
  'conversation-messages:append': (input: import('@pkg/agent/database/models/ConversationMessagesModel').AppendConversationMessageInput | import('@pkg/agent/database/models/ConversationMessagesModel').AppendConversationMessageInput[]) => { success: boolean; error?: string };
  'conversation-messages:list': (conversationId: string, opts?: import('@pkg/agent/database/models/ConversationMessagesModel').ListConversationMessagesOptions) => { success: boolean; data: import('@pkg/agent/database/models/ConversationMessagesModel').ConversationMessageRecord[]; error?: string };
  'conversation-messages:count': (conversationId: string) => { success: boolean; data: number; error?: string };
  // #endregion

  // #region Debug & Monitoring
  'debug-heartbeat-status':    () => { initialized: boolean; isExecuting: boolean; lastTriggerMs: number; schedulerRunning: boolean; totalTriggers: number; totalErrors: number; totalSkips: number; uptimeMs: number };
  'debug-heartbeat-history':   (limit?: number) => { ts: number; type: string; message: string; durationMs?: number; error?: string; meta?: Record<string, unknown> }[];
  'debug-heartbeat-schedule':  () => { enabled: boolean; delayMinutes: number; nextTriggerMs: number };
  'debug-conversations-list':  () => { id: string; type: string; name: string; startedAt: string; completedAt?: string; status?: string; error?: string; channel?: string }[];
  'debug-conversation-events': (conversationId: string) => { ts: string; type: string; [key: string]: unknown }[];
  'debug-health-check':        () => Record<string, { name: string; ok: boolean; port?: number; error?: string }>;
  'debug-active-agents':       () => { agentId: string; name: string; role: string; channel: string; type: string; status: string; startedAt: number; lastActiveAt: number; description: string; statusNote?: string }[];
  'debug-errors':              (limit?: number) => { conversationId: string; type: string; name: string; startedAt: string; error: string; channel?: string }[];
  'debug-ws-stats':            () => Record<string, { connected: boolean; reconnectAttempts: number; pendingMessages: number; subscribedChannels: string[] }>;
  'debug-ws-tap':              (enabled: boolean) => { ok: boolean; error?: string };
  'debug-ws-messages':         (connectionId?: string, limit?: number) => { connectionId: string; direction: 'in' | 'out'; message: any; ts: number }[];
  'debug-service-detail':      (serviceKey: string) => any;
  'debug-live-start':          () => { ok: boolean; error?: string };
  'debug-live-stop':           () => { ok: boolean; error?: string };
  // #endregion

  // #region Config API (integration YAML -> live API calls)
  'configapi-list-integrations': () => ({
    slug:      string;
    name:      string;
    baseUrl:   string;
    version:   string;
    endpoints: {
      name:        string;
      path:        string;
      method:      'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
      description: string;
      auth:        'required' | 'optional' | 'none';
      queryParams: { key: string; type: string; required?: boolean; default?: any; description?: string; enum?: string[] }[];
    }[];
  } | null)[];
  'configapi-reload': () => string[];
  'configapi-call':   (slug: string, endpointName: string, params: Record<string, any>, options?: Record<string, any>) => any;
  // #endregion

  // #region Recipe Docker (recipe container status, log streaming, PTY shell)
  'recipe-docker-status': (slug: string) => {
    running:    boolean;
    containers: { name: string; service: string; state: string; status: string; ports: string[] }[];
    webPorts?:  number[];
    error?:     string;
  };
  'recipe-rail-apps': () => {
    slug: string; label: string; icon: string; url: string;
    level: 'ok' | 'warn' | 'bad' | 'unknown'; summary: string;
  }[];
  'recipe-logs-start':   (slug: string, service?: string) => { sessionId: string };
  'recipe-logs-stop':    (sessionId: string) => { ok: boolean };
  'recipe-shell-open':   (slug: string, containerName: string, cols?: number, rows?: number) => { sessionId?: string; error?: string };
  'recipe-shell-input':  (sessionId: string, data: string) => { ok: boolean };
  'recipe-shell-resize': (sessionId: string, cols: number, rows: number) => { ok: boolean };
  'recipe-shell-close':  (sessionId: string) => { ok: boolean };
  'recipe-start':        (slug: string) => { ok: boolean; stdout?: string; stderr?: string; error?: string };
  'recipe-start-stream': (slug: string) => { sessionId: string };
  'recipe-stop':         (slug: string) => { ok: boolean; stdout?: string; stderr?: string; error?: string };
  // #endregion
}

/**
 * IpcRendererEvents describes events that the main process may send to the renderer
 * process, i.e. webContents.send() -> ipcRenderer.on().
 */
export interface IpcRendererEvents {
  'slack-routing:status-changed': () => void;
  'mac-link:changed': (peers: import('@pkg/main/macLink/pairing/MacPairingService').PeerView[]) => void;
  'tailscale:status-changed': (status: import('@pkg/shared/tailscale').TailnetStatus) => void;
  'tailscale:devices-changed': (devices: import('@pkg/shared/tailscale').SullaNetDevice[]) => void;
  'tailscale:approval-requested': (device: import('@pkg/shared/tailscale').SullaNetDevice) => void;
  'remote-web:status-changed': (status: import('@pkg/shared/remoteAccess').RemoteAccessStatus) => void;
  /** Any chat's heartbeat changed; Live Agents re-reads heartbeats-admin:list. */
  'heartbeats-admin:changed': () => void;
  'remote-tabs:command': (command: import('@pkg/shared/remoteAccess').RemoteTabCommand) => void;
  'inline-browser:session-updated': (snapshot: InlineBrowserSessionSnapshot) => void;
  'remote-chat:frame': (frame: Record<string, unknown>) => void;
  'sulla:theme-changed': (theme: string) => void;
  'sulla:primary-color-changed': (color: string | null) => void;
  'app:shutting-down': () => void;
  'internal-tab-view:crashed': (tabId: string) => void;
  'internal-tab-view:chat-running': (...args: ChatTabActivityArgs) => void;
  'internal-tab-view:owner-chat-request': (request: import('@pkg/shared/ownerChatNavigation').OwnerChatNavigationRequest) => void;
  'internal-tab-view:open-workspace-tab': (request: import('@pkg/shared/workspaceTabRequest').WorkspaceTabRequest) => void;
  'internal-tab-view:updated': (tabId: string, descriptor: unknown) => void;
  'internal-tab-view:rename': (tabId: string, title: string) => void;
  'internal-tab-view:reload-document': (tabId: string, documentFile: { fileId: string; path?: string; collectionId?: string | null; reloadNonce?: number }) => void;
  'internal-tab-view:loaded': (tabId: string) => void;
  'conversation-servers:changed': (event: { channelId: string }) => void;
  'conversation-agent-dms:changed': (event: { dmId: string }) => void;
  'tabs:release': (transferId: string, tabId: string) => void;
  'tabs:release-finalize': (transferId: string, tabId: string) => void;
  'tabs:adopt': (transferId: string, descriptor: import('@pkg/composables/useBrowserTabs').BrowserTab, transient?: Record<string, unknown>, screenX?: number, screenY?: number) => void;
  'tabs:activate': (transferId: string, tabId: string) => void;
  'threat-proxy:status-changed': (status: import('@pkg/main/threat-proxy').ThreatProxyStatus) => void;

  'model-routing:changed': () => void;
  'model-routing:status': (providers: import('@pkg/agent/languagemodels/modelRoutingTypes').RoutingProviderInfo[]) => void;
  'extension-permission-needed': (event: import('@pkg/agent/extensions/HookRegistry').HookAuditEvent) => void;
  [channel:`sulla-files:live:${string}`]:(event:import('@pkg/pages/files/liveTypes').FilesLiveEvent)=>void;

  'recipe-rail-apps-changed': (apps: {
    slug: string; label: string; icon: string; url: string;
    level: 'ok' | 'warn' | 'bad' | 'unknown'; summary: string;
  }[]) => void;
  'files-ui:changed': (change:{ collectionId:string; seq:string; paths:string[] }) => void;
  'sulla-files:spreadsheet-changed': (change:{ watchId:string; fileId:string; currentVersion:string | null; path:string; collectionId:string }) => void;
  'sheetdb:page:changed': (change:{bridgeToken:string;subscriptionId:string;rows:import('@pkg/shared/spreadsheet/database/SheetDatabaseContracts').SheetDbRow[];error?:string}) => void;
  'files-ui:upload-progress': (progress: { current: number; total: number; name: string; percent: number; done: boolean }) => void;
  'files-ui:native-runtime-changed': (status: import('@pkg/utils/sullaFilesNativeSource').SullaFilesNativeRuntimeStatus) => void;
  // #region Files App Bridge push events (main → renderer)
  'files-app:chat-event':      (event: FilesAppChatEvent) => void;
  'files-app:file-changed':    (event: FilesAppFileChangedEvent) => void;
  'files-app:session-revoked': (event: FilesAppSessionRevokedEvent) => void;
  // #endregion
  'capture-studio:recording-state': (status: { recording: boolean }) => void;
  'chat-artifacts:changed': (change: import('@pkg/shared/chatArtifacts').ChatArtifactChangedEvent) => void;
  'chat-pane:show': (event: import('@pkg/shared/chatPane').ChatPaneShowEvent) => void;
  'chat-pane:reference': (record: import('@pkg/shared/chatPaneReference').ChatPaneReferenceRecord) => void;
  'decisions:changed': (record: import('@pkg/shared/decisions').DecisionRecord) => void;
  /** The host shell reloaded; refresh persisted attention before reusing a cached tab badge. */
  'decisions:refresh': () => void;
  /** The database answered again after an outage; reload lists that came back empty. */
  'database:available': () => void;
  'claude-oauth:progress':          (text: string) => void;
  /** First-run: VM + database are up, AI sign-in can start. */
  'first-run-ai:ready':             () => void;
  /** Pushed when the first-chat readiness changes. */
  'first-run:chat-ready-status':    (status: import('@pkg/main/chatReadiness').ChatReadyStatus) => void;
  'claude-oauth:url':               (url: string) => void;
  'sulla-cloud:other-device-signin-code': (payload: { requestId: string; code: string; expiresAt: string; requestingDeviceId: string; requestingDeviceName: string }) => void;
  'claude-oauth:stage':             (text: string) => void;
  'claude-oauth:result':            (result: import('@pkg/utils/claudeOAuthContract').ClaudeOAuthResult) => void;
  'desktop-relay:status-changed':   (status: { pairedUserId: string; connected: boolean; lastError?: string }) => void;
  'sulla-cloud-connection:status-changed': (status: Record<string, any>) => void;
  'tab-context-menu:closed':        (requestId: string) => void;
  'tab-context-menu:selected':      (requestId: string, action: string) => void;
  'tab-hover:closed':               (payload: { id: string }) => void;
  'tab-hover:editing-state':        (payload: { id: string; editing: boolean }) => void;
  'tab-hover:renamed':              (requestId: string, tabId: string, title: string) => void;
  'tab-group-popover:data':         (payload: TabGroupPopoverRequest) => void;
  'tab-group-popover:changed':      (requestId: string, change: TabGroupPopoverChange) => void;
  'tab-group-popover:closed':       (requestId: string) => void;
  'more-menu:selected':             (action: string, extra: Record<string, unknown> | null) => void;
  'more-menu:fetch-history':        () => void;
  'browser-context-menu:ai-action': (payload: {
    tabId:  string;
    action: string;
    text?:  string;
    lang?:  string;
    url?:   string;
  }) => void;
  'browser-tab-view:user-input': (payload: { tabId: string }) => void;
  'bookmarks:changed':           () => void;
  'browser-tab-view:state-update': (payload: {
    tabId:        string;
    url:          string;
    title:        string;
    canGoBack:    boolean;
    canGoForward: boolean;
    isLoading:    boolean;
  }) => void;
  'gateway-transcript':     (event: { event_type: string; text?: string; speaker?: string; session_id?: string; is_final?: boolean }) => void;
  'audio-driver:mic-vad':   (data: { level?: number; [key: string]: unknown }) => void;
  'voice-kokoro-status-changed': (status: { phase: 'missing' | 'downloading' | 'extracting' | 'ready' | 'error'; progress: number; error?: string; bytes: number }) => void;
  'workflow-files-changed': () => void;
  'backend-locked':         (action?: string) => void;
  'backend-unlocked':       () => void;
  'settings-update': (
    settings: import('@pkg/config/settings').Settings
  ) => void;
  'settings-read':        (settings: import('@pkg/config/settings').Settings) => void;
  'settings-write-error': (error: any) => void;
  'get-app-version':      (version: string) => void;
  'update-state':         (state: import('@pkg/main/update').UpdateState) => void;
  'updater:state':        (state: import('@pkg/main/update/UpdateManager').RichUpdateState) => void;
  'always-debugging':     (status: boolean) => void;
  'is-debugging':         (status: boolean) => void;
  'k8s-progress': (
    progress: Readonly<{
      current:         number;
      max:             number;
      description?:    string;
      transitionTime?: Date;
    }>
  ) => void;
  'startup-progress':   (snapshot: import('@pkg/utils/startupProgress').StartupProgressSnapshot) => void;
  'k8s-check-state':    (state: import('@pkg/backend/backend').State) => void;
  'k8s-current-engine': (
    engine: import('@pkg/config/settings').ContainerEngine
  ) => void;
  'kubernetes-errors-details': (
    titlePart: string,
    mainMessage: string,
    failureDetails: import('@pkg/backend/backend').FailureDetails
  ) => void;
  'update-network-status': (status: boolean) => void;

  // #region Images
  'images-process-cancelled': () => void;
  'images-process-ended':     (exitCode: number) => void;
  'images-process-output':    (data: string, isStdErr: boolean) => void;
  'ok:images-process-output': (data: string) => void;
  'images-changed': (
    images: { imageName: string; tag: string; imageID: string; size: string }[]
  ) => void;
  'images-check-state':       (state: boolean) => void;
  'images-namespaces':        (namespaces: string[]) => void;
  'container-process-output': (data: string, isStdErr: boolean) => void;
  // #endregion

  // #region dialog
  'dialog/mounted':  () => void;
  'dialog/populate': (...args: any) => void;
  'dialog/size':     (size: { width: number; height: number }) => void;
  'dialog/options':  (...args: any) => void;
  'dialog/close':    (...args: any) => void;
  'dialog/error':    (args: any) => void;
  'dialog/info':     (args: Record<string, string>) => void;
  'dashboard-open':  () => void;
  // #endregion

  // #region tab navigation
  route: (route: {
    name?:      string;
    path?:      string;
    direction?: Direction;
  }) => void;
  // #endregion

  // #region extensions
  // The list of installed extensions may have changed.
  'extensions/changed':        () => void;
  'extensions/spawn/close':    (id: string, code: number) => void;
  'extensions/spawn/error':    (id: string, error: Error | NodeJS.Signals) => void;
  'extensions/spawn/output': (
    id: string,
    data: { stdout: string } | { stderr: string }
  ) => void;
  // #endregion

  // #region window
  'window/blur': (state: boolean) => void;
  // #endregion

  // #region preferences
  'preferences/changed': () => void;
  // #endregion

  // #region Versions
  'versions/macOs': (macOsVersion: semver.SemVer) => void;
  // #endregion

  // #region Host
  'host/isArm': (isArm: boolean) => void;
  // #endregion

  // #region Snapshots
  'snapshot-cancel': () => void;
  // #endregion

  // #region IPC Message Bus
  'message-bus:message': (channelId: string, message: any) => void;
  // #endregion

  // #region Model Provider Service
  'model-defaults:changed': (state: import('@pkg/agent/languagemodels/modelDefaultsTypes').ModelDefaultsState) => void;
  'model-provider:state-changed': (state: { primaryProvider: string; secondaryProvider: string; heartbeatProvider: string; subconsciousProvider: string; activeModelId: string; modelMode: 'local' | 'remote'; secondaryModelId: string; heartbeatModelId: string; subconsciousModelId: string }) => void;
  // #endregion

  // #region Agent Configuration
  'model-changed': (payload: { model: string; type: 'local' } | { model: string; type: 'remote'; provider: string }) => void;
  // #endregion

  // #region Conversation History
  'conversation-history:navigate':            (entry: { id: string; type: string; url?: string; title?: string; tab_id?: string; thread_id?: string }) => void;
  'conversation-history:show-all':            () => void;
  'conversation-history:restore-last-closed': () => void;
  'conversation-history:cleared':             (olderThan?: string) => void;
  // #endregion

  // #region Recipe Docker push events (main → renderer)
  'recipe-logs-data':    (sessionId: string, chunk: string) => void;
  'recipe-logs-end':     (sessionId: string) => void;
  'recipe-shell-data':   (sessionId: string, data: string) => void;
  'recipe-shell-exit':   (sessionId: string, exitCode: number) => void;
  'recipe-start-output': (sessionId: string, chunk: string) => void;
  'recipe-start-done':   (sessionId: string, exitCode: number) => void;
  // #endregion
}

/** In-process main-process events are typed separately; they are not renderer IPC. */
export interface IpcMainInternalEvents {
  'inline-browser:human-input': (sessionId: string) => void;
}
