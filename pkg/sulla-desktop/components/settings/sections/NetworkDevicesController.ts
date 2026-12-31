// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TAILSCALE_IPC } from '@pkg/shared/tailscale';

import type { SullaNetDevice } from '@pkg/shared/tailscale';

/** Renderer port used by network-device views. */
export interface NetworkDevicesIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(channel: string, listener: (...args: unknown[]) => void): unknown;
}

export interface NetworkDevicesControllerDependencies {
  ipc: NetworkDevicesIpc;
  confirmAction: (message: string) => boolean;
}

/** Owns approved-device, pending-approval, and revoke state for Settings and the app toast. */
export class NetworkDevicesController {
  devices: SullaNetDevice[] = [];
  available = true;
  loading = false;
  busyDeviceId: string | null = null;
  errorMessage = '';
  currentDeviceId: string | null = null;

  private readonly ipc: NetworkDevicesIpc;
  private readonly confirmAction: (message: string) => boolean;
  private readonly devicesChangedListener: (...args: unknown[]) => void;
  private readonly approvalRequestedListener: (...args: unknown[]) => void;
  private readonly dismissedDeviceIds = new Set<string>();
  private listening = false;
  private pendingToastDeviceId: string | null = null;
  private refreshSequence = 0;

  constructor(dependencies: NetworkDevicesControllerDependencies) {
    this.ipc = dependencies.ipc;
    this.confirmAction = dependencies.confirmAction;
    this.devicesChangedListener = () => { void this.refresh(); };
    this.approvalRequestedListener = (_event, payload) => this.receiveApprovalRequest(payload);
  }

  get pendingDevices(): SullaNetDevice[] {
    return this.devices.filter(device => device.approvalState === 'pending' && !device.isOtherAccount && !device.isCurrentDevice);
  }

  get accountApprovedDevices(): SullaNetDevice[] {
    return this.devices.filter(device => device.approvalState === 'approved' && !device.isOtherAccount);
  }

  get approvedDevices(): SullaNetDevice[] {
    return this.accountApprovedDevices;
  }

  get otherPeopleMacs(): SullaNetDevice[] {
    return this.devices.filter(device => device.approvalState === 'approved' && device.isOtherAccount === true);
  }

  get approvalPrompt(): SullaNetDevice | null {
    if (!this.pendingToastDeviceId) return null;

    return this.devices.find(device => device.deviceId === this.pendingToastDeviceId
      && device.approvalState === 'pending' && !device.isOtherAccount) ?? null;
  }

  get approvalPromptSubtitle(): string {
    const prompt = this.approvalPrompt;

    return prompt ? this.requestSubtitle(prompt) : '';
  }

  async mount(): Promise<void> {
    if (!this.listening) {
      this.ipc.on(TAILSCALE_IPC.devicesChanged, this.devicesChangedListener);
      this.ipc.on(TAILSCALE_IPC.approvalRequested, this.approvalRequestedListener);
      this.listening = true;
    }
    await Promise.all([this.refresh(), this.refreshCurrentDeviceId()]);
  }

  dispose(): void {
    if (!this.listening) return;
    this.ipc.removeListener(TAILSCALE_IPC.devicesChanged, this.devicesChangedListener);
    this.ipc.removeListener(TAILSCALE_IPC.approvalRequested, this.approvalRequestedListener);
    this.listening = false;
  }

  async refresh(): Promise<void> {
    const sequence = ++this.refreshSequence;
    this.loading = true;
    this.errorMessage = '';
    try {
      const response = await this.ipc.invoke(TAILSCALE_IPC.devices);
      if (!Array.isArray(response)) throw new Error('Device list response was not a list.');
      if (sequence !== this.refreshSequence) return;
      this.devices = response.map(value => this.parseDevice(value)).filter((device): device is SullaNetDevice => device !== null);
      this.available = true;
      if (!this.pendingToastDeviceId) {
        const pending = this.pendingDevices.find(device => !this.dismissedDeviceIds.has(device.deviceId));
        this.pendingToastDeviceId = pending?.deviceId ?? null;
      }
    } catch (error) {
      if (sequence !== this.refreshSequence) return;
      this.available = !this.isHandlerUnavailable(error);
      this.errorMessage = this.available
        ? 'Could not load your devices. Try again.'
        : 'Device controls are not available in this build yet.';
    } finally {
      if (sequence === this.refreshSequence) this.loading = false;
    }
  }

  async approveDevice(deviceId: string): Promise<void> {
    await this.updateApproval(deviceId, TAILSCALE_IPC.approveDevice, 'approved');
  }

  async denyDevice(deviceId: string): Promise<void> {
    await this.updateApproval(deviceId, TAILSCALE_IPC.denyDevice, 'denied');
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const device = this.devices.find(candidate => candidate.deviceId === deviceId);
    if (!device || this.isCurrentDevice(device)) return;
    const confirmation = device.isOtherAccount
      ? `Remove ${device.hostName} from your Sulla network?`
      : `Revoke ${device.hostName}? It will lose access to every device on your Sulla network.`;
    if (!this.confirmAction(confirmation)) return;
    await this.updateApproval(deviceId, TAILSCALE_IPC.revokeDevice, 'revoked');
  }

  dismissApprovalPrompt(): void {
    if (!this.pendingToastDeviceId) return;
    this.dismissedDeviceIds.add(this.pendingToastDeviceId);
    this.pendingToastDeviceId = null;
  }

  isCurrentDevice(device: SullaNetDevice): boolean {
    return device.isCurrentDevice === true || device.deviceId === this.currentDeviceId;
  }

  deviceTypeLabel(deviceType: SullaNetDevice['deviceType']): string {
    switch (deviceType) {
      case 'mac': return 'Mac';
      case 'phone': return 'Phone';
      default: return 'Device';
    }
  }

  routeLabel(device: SullaNetDevice): string {
    if (!device.online || device.route === 'offline') return 'Offline';
    if (device.route === 'direct') return 'Direct';
    if (device.route === 'cloud') return 'Via Cloud';

    return 'Online';
  }

  presenceLabel(device: SullaNetDevice): string {
    if (device.online) return 'active now';
    if (!device.lastSeen) return 'offline';
    const date = new Date(device.lastSeen);
    if (Number.isNaN(date.getTime())) return 'offline';

    return `last seen ${date.toLocaleString()}`;
  }

  requestAgeLabel(device: SullaNetDevice): string {
    if (!device.lastSeen) return 'just now';
    const elapsedMs = Date.now() - Date.parse(device.lastSeen);
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return 'recently';
    if (elapsedMs < 60_000) return 'just now';
    if (elapsedMs < 3_600_000) return `${Math.floor(elapsedMs / 60_000)} min ago`;
    if (elapsedMs < 86_400_000) return `${Math.floor(elapsedMs / 3_600_000)} hr ago`;

    return `${Math.floor(elapsedMs / 86_400_000)} days ago`;
  }

  requestSubtitle(device: SullaNetDevice): string {
    return `${this.deviceTypeLabel(device.deviceType)} · “${device.hostName}” · signed in ${this.requestAgeLabel(device)}`;
  }

  private async refreshCurrentDeviceId(): Promise<void> {
    try {
      const value = await this.ipc.invoke(TAILSCALE_IPC.status);
      const record = this.asRecord(value);
      if (typeof record?.deviceId === 'string') this.currentDeviceId = record.deviceId;
    } catch {
      // Older main-process builds don't expose the additive device id yet.
    }
  }

  private async updateApproval(
    deviceId: string,
    channel: string,
    nextState: SullaNetDevice['approvalState'],
  ): Promise<void> {
    if (!deviceId || this.busyDeviceId) return;
    this.busyDeviceId = deviceId;
    this.errorMessage = '';
    try {
      await this.ipc.invoke(channel, deviceId);
      this.devices = this.devices.map(device => device.deviceId === deviceId ? { ...device, approvalState: nextState } : device);
      if (this.pendingToastDeviceId === deviceId) this.pendingToastDeviceId = null;
      this.dismissedDeviceIds.delete(deviceId);
      await this.refresh();
    } catch (error) {
      this.errorMessage = this.isHandlerUnavailable(error)
        ? 'Device approvals are not available in this build yet.'
        : 'Could not update this device. Try again.';
    } finally {
      this.busyDeviceId = null;
    }
  }

  private receiveApprovalRequest(value: unknown): void {
    const record = this.asRecord(value);
    const candidate = this.parseDevice(record?.device ?? record?.request ?? value, true);
    if (candidate) {
      const pendingDevice = { ...candidate, approvalState: 'pending' as const };
      this.devices = this.withDevice(pendingDevice);
      if (!pendingDevice.isOtherAccount) {
        this.dismissedDeviceIds.delete(pendingDevice.deviceId);
        this.pendingToastDeviceId = pendingDevice.deviceId;
      }
    }
    void this.refresh();
  }

  private withDevice(device: SullaNetDevice): SullaNetDevice[] {
    const existing = this.devices.findIndex(candidate => candidate.deviceId === device.deviceId);
    if (existing < 0) return [device, ...this.devices];

    return this.devices.map(candidate => candidate.deviceId === device.deviceId ? device : candidate);
  }

  private parseDevice(value: unknown, pendingRequest = false): SullaNetDevice | null {
    const record = this.asRecord(value);
    if (!record || typeof record.deviceId !== 'string' || typeof record.hostName !== 'string') return null;
    if (record.deviceType !== 'mac' && record.deviceType !== 'phone' && record.deviceType !== 'other') return null;
    const validApproval = record.approvalState === 'pending' || record.approvalState === 'approved'
      || record.approvalState === 'denied' || record.approvalState === 'revoked';
    if (!validApproval && !pendingRequest) return null;

    const route = record.route === 'direct' || record.route === 'cloud' || record.route === 'offline' ? record.route : undefined;
    const trustSource = record.trustSource === 'sulla-account' || record.trustSource === 'lan-accepted' || record.trustSource === 'code'
      ? record.trustSource
      : undefined;

    return {
      deviceId: record.deviceId,
      ...(typeof record.nodeId === 'string' ? { nodeId: record.nodeId } : {}),
      hostName: record.hostName,
      deviceType: record.deviceType,
      ...(typeof record.os === 'string' ? { os: record.os } : {}),
      approvalState: validApproval ? record.approvalState as SullaNetDevice['approvalState'] : 'pending',
      online: record.online === true,
      ...(route ? { route } : {}),
      lastSeen: typeof record.lastSeen === 'string' ? record.lastSeen : null,
      ...(typeof record.isCurrentDevice === 'boolean' ? { isCurrentDevice: record.isCurrentDevice } : {}),
      ...(trustSource ? { trustSource } : {}),
      ...(typeof record.isOtherAccount === 'boolean' ? { isOtherAccount: record.isOtherAccount } : {}),
    };
  }

  private asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  }

  private isHandlerUnavailable(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);

    return /no handler|unknown (?:ipc )?channel|not registered|not implemented/i.test(message);
  }
}
