// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Backend selected for the current Sulla Tailscale session. */
export type TailnetMode = 'built-in' | 'system' | 'off';

/** Backend state values surfaced by the Tailscale LocalAPI. */
export type TailnetBackendState = 'NoState' | 'NeedsLogin' | 'NeedsMachineAuth' | 'Starting' | 'Running' | 'Stopped';

/** Public, secret-free projection of the local Tailscale node. */
export interface TailnetNode {
  nodeId: string;
  hostName: string;
  dnsName: string;
  ips: string[];
}

/** Approval state owned by Sulla Cloud, not the networking backend. */
export type TailnetApprovalState = 'signed_out' | 'waiting_for_cloud' | 'pending_approval' | 'approved' | 'denied' | 'revoked';

/** Stable main-process status shared with Settings and Remote Access callers. */
export interface TailnetStatus {
  mode: TailnetMode;
  enabled: boolean;
  backendState: TailnetBackendState;
  loggedIn: boolean;
  authUrl: string | null;
  self: TailnetNode | null;
  tailnetName: string | null;
  userLogin: string | null;
  httpsCertsEnabled: boolean;
  version: string;
  /** Additive Sulla Cloud fields; omitted by older main-process builds. */
  deviceId?: string | null;
  approvalState?: TailnetApprovalState;
  pendingCount?: number;
  lastError?: string | null;
}

/** Device membership and route information returned by Sulla Cloud. */
export interface SullaNetDevice {
  deviceId: string;
  nodeId?: string;
  hostName: string;
  deviceType: 'mac' | 'phone' | 'other';
  os?: string;
  approvalState: 'pending' | 'approved' | 'denied' | 'revoked';
  online: boolean;
  route?: 'direct' | 'cloud' | 'offline';
  lastSeen: string | null;
  isCurrentDevice?: boolean;
  trustSource?: 'sulla-account' | 'lan-accepted' | 'code';
  isOtherAccount?: boolean;
}

/** A peer advertised by the selected Tailscale backend. */
export interface TailnetPeer {
  nodeId: string;
  hostName: string;
  dnsName: string;
  ips: string[];
  os: string;
  online: boolean;
  lastSeen: string | null;
  userLogin: string | null;
  ownerStatus?: 'confirmed' | 'tagged' | 'unavailable';
  isSulla?: boolean;
}

/** Error codes callers may use to present a safe, actionable failure. */
export type TailscaleErrorCode = 'not_enabled' | 'needs_login' | 'daemon_failed' | 'peer_unreachable' | 'timeout';

/** Events emitted by the main-process Tailscale service. */
export type TailnetEvent =
  | { type: 'status-changed'; status: TailnetStatus }
  | { type: 'peers-changed'; peers: TailnetPeer[] };

/** Listener for status and tailnet membership changes. */
export type TailnetListener = (event: TailnetEvent) => void;

/** Timeout options accepted by `dial`. */
export interface TailnetDialOptions {
  timeoutMs?: number;
}

/** Renderer-facing channel names; handlers remain registered in the main process. */
export const TAILSCALE_IPC = {
  status: 'tailscale:status',
  login: 'tailscale:login',
  logout: 'tailscale:logout',
  setEnabled: 'tailscale:set-enabled',
  statusChanged: 'tailscale:status-changed',
  devices: 'tailscale:devices',
  approveDevice: 'tailscale:approve-device',
  denyDevice: 'tailscale:deny-device',
  revokeDevice: 'tailscale:revoke-device',
  devicesChanged: 'tailscale:devices-changed',
  approvalRequested: 'tailscale:approval-requested',
} as const;
