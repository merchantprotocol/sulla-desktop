// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { app, ipcMain, powerSaveBlocker } from 'electron';
import WebSocket from 'ws';

import type { VMBackend } from '@pkg/backend/backend';
import { supportCloudRequest } from '@pkg/main/support/supportCloud';
import { supportDeviceIdentity } from '@pkg/main/support/supportIdentity';
import { supportUpdateBridge } from '@pkg/main/support/SupportUpdateBridge';
import { SupportStateStore, type RemoteSupportActivity, type SupportState } from '@pkg/main/supportState';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';
import { supportWindowHost } from '@pkg/window/SupportWindowHost';

const console = Logging.background;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const POLL_MS = 3_000;
// The device-tools DO auto-responds to "ping" with "pong" via
// setWebSocketAutoResponse without waking from hibernation. Keeps the pipe
// warm through NAT/proxy idle timeouts; a missed pong means the socket is
// dead even if `close` never fires.
const PING_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 10_000;
const MAX_ACTIVITY = 500;
const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;
const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const AI_PROVIDERS = new Set(['anthropic', 'claude', 'openai', 'codex', 'google', 'gemini', 'xai', 'grok', 'ollama', 'local']);
const agentWindowsApi = (): any => require('@pkg/window/agentWindows');

type Runtime = Pick<VMBackend, 'state' | 'memory' | 'executor' | 'start' | 'stop'>;
type JsonObject = Record<string, unknown>;
type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError: boolean };

interface JsonRpcBody { method?: string; params?: { name?: string; arguments?: unknown } }
interface SupportRpcFrame {
  type: 'rpc';
  id: string;
  support?: { eventId: string; sessionId: string; tool: string };
  // Workers #205 sends the JSON-RPC under envelope.body; older Workers send
  // the JSON-RPC as envelope itself.
  envelope?: JsonRpcBody & { body?: JsonRpcBody };
}

const TOOLS = [
  { name: 'support.logs.tail', description: 'Read redacted Sulla app, runtime, container, or AI logs.', inputSchema: { type: 'object', properties: { source: { enum: ['app', 'runtime', 'containers', 'ai'] }, lines: { type: 'integer', minimum: 1, maximum: 2000 } }, required: ['source'], additionalProperties: false }, mutates: false },
  { name: 'support.runtime.status', description: 'Show Electron-side Sulla runtime status even when the VM is down.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, mutates: false },
  { name: 'support.runtime.restart', description: 'Restart the Sulla runtime VM from Electron.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, mutates: true },
  { name: 'support.container.restart', description: 'Restart one named Sulla runtime container.', inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['name'], additionalProperties: false }, mutates: true },
  { name: 'support.diagnostics.snapshot', description: 'Read a bounded Sulla runtime diagnostic snapshot.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, mutates: false },
  { name: 'support.containers.list', description: 'List Sulla runtime containers.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, mutates: false },
  { name: 'support.containers.restart', description: 'Restart one Sulla runtime container.', inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['name'], additionalProperties: false }, mutates: true },
  { name: 'support.containers.logs', description: 'Read redacted logs for one Sulla runtime container.', inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 128 }, lines: { type: 'integer', minimum: 1, maximum: 2000 } }, required: ['name'], additionalProperties: false }, mutates: false },
  { name: 'support.containers.set_memory_limit', description: 'Set a safe memory limit for one Sulla runtime container.', inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 128 }, memoryMiB: { type: 'integer', minimum: 256, maximum: 8192 } }, required: ['name', 'memoryMiB'], additionalProperties: false }, mutates: true },
  { name: 'support.ai.retry_connection', description: 'Retry one named Sulla AI provider service.', inputSchema: { type: 'object', properties: { provider: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['provider'], additionalProperties: false }, mutates: true },
  { name: 'support.update.set_channel', description: 'Select a signed Sulla update channel or pinned signed version.', inputSchema: { type: 'object', properties: { channel: { enum: ['lts', 'nightly'] }, pinnedVersion: { type: ['string', 'null'] } }, required: ['channel'], additionalProperties: false }, mutates: true },
  { name: 'support.update.check_and_install', description: 'Check, download, verify, and install a signed Sulla update.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, mutates: true },
  { name: 'support.runtime.exec', description: 'Run an audited command inside the Sulla runtime VM, never on the host Mac.', inputSchema: { type: 'object', properties: { command: { type: 'string', minLength: 1, maxLength: 8192 }, cwd: { type: 'string', minLength: 1, maxLength: 512 }, timeoutSec: { type: 'integer', minimum: 1, maximum: 600 } }, required: ['command'], additionalProperties: false }, mutates: true },
  { name: 'support.update.status', description: 'Read the Sulla update channel and installer status.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, mutates: false },
] as const;

function stateStore() { return new SupportStateStore(app.getPath('userData')) }
function now() { return new Date().toISOString() }
function redacted(value: string): string {
  return value
    .replace(/(bearer|authorization|token|api[_-]?key|password|secret|cookie)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{16,}\b/g, '[redacted]')
    .replace(/\/(?:Users|home)\/[^\s/]+/g, '~');
}
function plainSummary(tool: string): string {
  return ({
    'support.logs.tail': 'Support read redacted Sulla logs',
    'support.diagnostics.snapshot': 'Support checked Sulla diagnostics',
    'support.containers.list': 'Support checked Sulla containers',
    'support.containers.restart': 'Support restarted a Sulla container',
    'support.container.restart': 'Support restarted a Sulla container',
    'support.containers.logs': 'Support read redacted container logs',
    'support.containers.set_memory_limit': 'Support changed a Sulla container memory limit',
    'support.ai.retry_connection': 'Support retried an AI connection',
    'support.update.set_channel': 'Support changed the signed update channel',
    'support.update.check_and_install': 'Support checked and installed a signed update',
    'support.update.status': 'Support checked update status',
    'support.runtime.exec': 'Support ran a command inside the Sulla runtime VM',
    'support.runtime.status': 'Support checked the Sulla runtime status',
    'support.runtime.restart': 'Support restarted the Sulla runtime VM',
  } as Record<string, string>)[tool] || 'Support ran a Sulla support action';
}
function safeInput(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(value as JsonObject)) {
    if (['name', 'source', 'lines', 'memoryMiB', 'provider', 'channel', 'pinnedVersion'].includes(key) && (item === null || ['string', 'number', 'boolean'].includes(typeof item))) result[key] = item;
  }
  return result;
}
function persistActivity(eventId: string, tool: string, input: unknown): RemoteSupportActivity {
  const command = tool === 'support.runtime.exec' && input && typeof input === 'object' && typeof (input as JsonObject).command === 'string' ? String((input as JsonObject).command) : undefined;
  const activity: RemoteSupportActivity = { id: eventId, tool, summary: plainSummary(tool), inputSummary: safeInput(input), ...(command ? { fullCommand: command } : {}), status: 'started', startedAt: now() };
  stateStore().update(state => { state.remote.activity = [activity, ...state.remote.activity.filter(item => item.id !== eventId)].slice(0, MAX_ACTIVITY) });
  broadcast();
  return activity;
}
function finishActivity(eventId: string, status: RemoteSupportActivity['status'], started: number, output?: string) {
  stateStore().update((state) => {
    const item = state.remote.activity.find(entry => entry.id === eventId);
    if (!item) return;
    item.status = status; item.completedAt = now(); item.durationMs = Math.max(0, Date.now() - started);
    if (output !== undefined) item.output = output;
  });
  broadcast();
}
function broadcast() {
  const state = stateStore().read();
  supportWindowHost.send('support:remote-state', state.remote);
  supportWindowHost.getWindow('support-center')?.webContents.send('support:remote-state', state.remote);
}
async function jsonCloud(method: string, pathname: string, body?: unknown, headers?: Record<string, string>, exactDeviceId?: string): Promise<any> {
  const response = await supportCloudRequest(method, pathname, { headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }, exactDeviceId);
  const value = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(value?.message || value?.error || `Support request failed (${ response.status })`) as Error & { code?: string; status?: number };
    error.code = value?.error; error.status = response.status; throw error;
  }
  return value;
}
function integer(value: unknown, fallback: number, min: number, max: number): number {
  const result = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(result) || result < min || result > max) throw new Error(`Expected an integer from ${ min } to ${ max }.`);
  return result;
}
function exactKeys(args: unknown, allowed: string[]): JsonObject {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object.');
  const value = args as JsonObject;
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Unsupported tool argument.');
  return value;
}
function textResult(value: unknown, isError = false): ToolResult { return { content: [{ type: 'text', text: JSON.stringify(value) }], isError } }

export class RemoteSupportService {
  private runtime?: Runtime;
  private socket?: WebSocket;
  private reconnect?: ReturnType<typeof setTimeout>;
  private poll?: ReturnType<typeof setInterval>;
  private starting = false;
  private reconnectAttempt = 0;
  private pingTimer?: ReturnType<typeof setInterval>;
  private pongTimeout?: ReturnType<typeof setTimeout>;
  private lastPongAt = 0;
  private keepAwakeId?: number;

  configureRuntime(runtime: Runtime) { this.runtime = runtime }

  start() {
    if (!this.poll) {
      this.poll = setInterval(() => { this.syncKeepAwake(); void this.refreshSession() }, POLL_MS);
      this.poll.unref?.();
    }
    void this.restore();
  }

  stop() {
    if (this.reconnect) clearTimeout(this.reconnect);
    if (this.poll) clearInterval(this.poll);
    this.reconnect = undefined; this.poll = undefined; this.reconnectAttempt = 0;
    this.teardownHeartbeat();
    this.socket?.close(); this.socket = undefined;
    this.setKeepAwake(false);
  }

  /**
   * Hold off idle system sleep while a support grant is live. A sleeping Mac
   * keeps its support socket open at the TCP level (TCPKeepAlive offload), so
   * Cloud still sees the host as online, but every RPC frame waits undelivered
   * until the next DarkWake and the supporter's call times out. Called on every
   * session poll, so any path that clears the grant releases the hold.
   */
  private syncKeepAwake() {
    const grant = this.state().remote.grant;
    this.setKeepAwake(!!grant && Date.parse(grant.expiresAt) > Date.now());
  }

  private setKeepAwake(on: boolean) {
    if (on === (this.keepAwakeId !== undefined)) return;
    try {
      if (on) this.keepAwakeId = powerSaveBlocker.start('prevent-app-suspension');
      else {
        if (powerSaveBlocker.isStarted(this.keepAwakeId!)) powerSaveBlocker.stop(this.keepAwakeId!);
        this.keepAwakeId = undefined;
      }
      console.info(`[RemoteSupport] keep-awake ${ on ? 'on' : 'off' }`);
    } catch (error) { console.warn('[RemoteSupport] keep-awake toggle failed:', error) }
  }

  state(): SupportState { return stateStore().read() }

  channelStatus(): { connected: boolean; lastPongAt: number; reconnectAttempt: number } {
    return { connected: this.socket?.readyState === WebSocket.OPEN, lastPongAt: this.lastPongAt, reconnectAttempt: this.reconnectAttempt };
  }

  async request(message: string): Promise<SupportState> {
    const clean = message.trim();
    if (!clean || clean.length > 4000) throw new Error('Describe the problem in 1 to 4,000 characters.');
    const deviceId = supportDeviceIdentity.readEnrolled();
    if (!deviceId) throw new Error('This Desktop is not enrolled for remote support.');
    const metadata = { name: require('node:os').hostname() || 'Sulla Desktop' };
    const token = crypto.randomBytes(32).toString('base64url');
    const result = await jsonCloud('POST', '/support/sessions', {
      deviceId, message: clean, appVersion: app.getVersion(), platform: `${ process.platform }-${ process.arch }`,
      deviceName: metadata.name, updateChannel: supportUpdateBridge.status().channel, runtimeHealth: this.runtimeHealth(), token,
    }, undefined, deviceId);
    const session = result.session;
    const expiresAt = result.grant?.expiresAt;
    if (!session?.id || session.deviceId !== deviceId) throw new Error('Cloud did not return a support session.');
    if (session.status !== 'active' || typeof expiresAt !== 'string' || !(Date.parse(expiresAt) > Date.now())) {
      stateStore().update((state) => { state.remote = { status: 'waiting', sessionId: session.id, message: clean, requestedAt: session.createdAt || now(), activity: [] } });
      broadcast(); this.syncKeepAwake();
      return this.state();
    }
    stateStore().update((state) => { state.remote = { status: 'connected', sessionId: session.id, message: clean, requestedAt: session.createdAt || now(), approvedAt: session.createdAt || now(), expiresAt, grant: { sessionId: session.id, token, deviceId, expiresAt }, activity: [] } });
    broadcast(); this.syncKeepAwake();
    try { await this.ensureHost() } catch (error) { console.warn('[RemoteSupport] initial host connection deferred:', error) }
    void this.reportDeviceStatus().catch(error => console.debug('[RemoteSupport] initial device status report deferred:', error));
    return this.state();
  }

  async approve(): Promise<SupportState> {
    const current = this.state().remote;
    if (current.status !== 'approval' || !current.sessionId) throw new Error('This support request is not ready for approval.');
    const token = crypto.randomBytes(32).toString('base64url');
    const deviceId = supportDeviceIdentity.readEnrolled();
    if (!deviceId) throw new Error('This Desktop is not enrolled for remote support.');
    const result = await jsonCloud('POST', `/support/sessions/${ encodeURIComponent(current.sessionId) }/approve`, { token, deviceId }, undefined, deviceId);
    if (result.session?.id !== current.sessionId || result.session?.deviceId !== deviceId || this.state().remote.sessionId !== current.sessionId || this.state().remote.status !== 'approval') {
      throw new Error('Support approval no longer matches this device and session.');
    }
    const expiresAt = result.grant?.expiresAt;
    if (result.session.status !== 'active' || typeof expiresAt !== 'string' || !(Date.parse(expiresAt) > Date.now())) throw new Error('Cloud did not return a support expiry.');
    stateStore().update((state) => {
      state.remote.status = 'connected'; state.remote.approvedAt = result.session?.approvedAt || now(); state.remote.expiresAt = expiresAt;
      state.remote.grant = { sessionId: current.sessionId!, token, deviceId, expiresAt };
    });
    broadcast(); this.syncKeepAwake();
    await this.ensureHost();
    await this.reportDeviceStatus();
    return this.state();
  }

  async end(reason = 'ended_by_user'): Promise<SupportState> {
    const current = this.state().remote;
    stateStore().clearGrant(reason);
    if (current.sessionId) stateStore().update(state => { state.remote.pendingCloudEnd = { sessionId: current.sessionId!, reason } });
    broadcast(); this.syncKeepAwake();
    this.socket?.close(); this.socket = undefined;
    if (current.sessionId) void this.flushPendingEnd();
    return this.state();
  }

  private async restore() {
    const grant = this.state().remote.grant;
    if (!grant) return;
    if (!(Date.parse(grant.expiresAt) > Date.now())) { stateStore().clearGrant('expired'); broadcast(); return }
    try {
      const result = await jsonCloud('GET', `/support/sessions/${ encodeURIComponent(grant.sessionId) }/grant`, undefined, { 'X-Sulla-Support-Token': grant.token }, grant.deviceId);
      if (!this.isCurrentGrant(grant)) return;
      if (result.active !== true || result.deviceId !== grant.deviceId || result.sessionId !== grant.sessionId
        || typeof result.expiresAt !== 'string' || !(Date.parse(result.expiresAt) > Date.now())) {
        stateStore().clearGrant('grant_invalid'); broadcast(); this.socket?.close(); this.syncKeepAwake(); return;
      }
      stateStore().update((state) => { state.remote.status = 'connected'; state.remote.expiresAt = result.expiresAt; state.remote.offeredBy = result.acceptedByName || state.remote.offeredBy; if (state.remote.grant) state.remote.grant.expiresAt = result.expiresAt });
      broadcast(); this.syncKeepAwake(); await this.ensureHost(); await this.reportDeviceStatus();
    } catch (error: any) {
      if (!this.isCurrentGrant(grant)) return;
      if (error?.status === 403) { stateStore().clearGrant(error.code === 'support_grant_invalid' ? 'revoked_or_expired' : 'grant_invalid'); broadcast() }
      else this.scheduleReconnect();
    }
  }

  private async refreshSession() {
    const remote = this.state().remote;
    if (remote.pendingCloudEnd) { await this.flushPendingEnd(); return }
    if (!remote.sessionId || !['waiting', 'approval', 'connected'].includes(remote.status)) return;
    try {
      const deviceId = remote.grant?.deviceId ?? supportDeviceIdentity.readEnrolled();
      if (!deviceId) return;
      const { session } = await jsonCloud('GET', `/support/sessions/${ encodeURIComponent(remote.sessionId) }`, undefined, undefined, deviceId);
      const current = this.state().remote;
      if (current.sessionId !== remote.sessionId || current.status !== remote.status || current.grant?.token !== remote.grant?.token
        || session?.id !== remote.sessionId || session.deviceId !== deviceId) return;
      if (session.status === 'awaiting_user_approval' && remote.status === 'waiting') {
        stateStore().update((state) => { state.remote.status = 'approval'; state.remote.offeredAt = session.acceptedAt; state.remote.offeredBy = session.acceptedByName || session.acceptedBy || 'Sulla support'; state.remote.expiresAt = session.expiresAt });
        broadcast();
      } else if (session.status === 'active' && remote.status === 'connected') {
        stateStore().update((state) => { state.remote.expiresAt = session.expiresAt; if (state.remote.grant) state.remote.grant.expiresAt = session.expiresAt });
        broadcast();
      } else if (session.status === 'ended' || session.status === 'expired') {
        stateStore().clearGrant(session.status); broadcast(); this.socket?.close(); this.socket = undefined;
      }
    } catch (error) { console.debug('[RemoteSupport] session poll failed:', error) }
  }

  private async flushPendingEnd() {
    const pending = this.state().remote.pendingCloudEnd;
    if (!pending) return;
    try {
      await jsonCloud('POST', `/support/sessions/${ encodeURIComponent(pending.sessionId) }/end`, { reason: pending.reason });
      stateStore().update(state => { delete state.remote.pendingCloudEnd });
      broadcast();
    } catch (error) { console.debug('[RemoteSupport] Cloud end is pending until connectivity returns:', error) }
  }

  private isCurrentGrant(grant: NonNullable<SupportState['remote']['grant']>): boolean {
    const remote = this.state().remote;
    const current = remote.grant;
    return remote.sessionId === grant.sessionId && current?.sessionId === grant.sessionId
      && current.deviceId === grant.deviceId && current.token === grant.token
      && Date.parse(current.expiresAt) > Date.now();
  }

  private async ensureHost() {
    if (this.starting || this.socket?.readyState === WebSocket.OPEN || !this.state().remote.grant) return;
    this.starting = true;
    try {
      const grant = this.state().remote.grant!;
      if (!this.isCurrentGrant(grant)) return;
      const deviceId = grant.deviceId;
      console.info('[RemoteSupport] requesting host ticket');
      const ticket = await jsonCloud('POST', '/device-tools/tickets', { deviceId, role: 'host', sessionId: grant.sessionId }, undefined, deviceId);
      if (!this.isCurrentGrant(grant)) return;
      console.info('[RemoteSupport] host ticket received');
      await new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(ticket.url);
        const timeout = setTimeout(() => { socket.terminate(); reject(new Error('Support channel connection timed out.')) }, 15_000);
        socket.once('open', () => {
          clearTimeout(timeout);
          if (!this.isCurrentGrant(grant)) { socket.close(); resolve(); return; }
          this.reconnectAttempt = 0; this.socket = socket; this.lastPongAt = Date.now();
          console.info('[RemoteSupport] socket open');
          this.attachSocket(socket, grant); this.startHeartbeat(socket); resolve();
        });
        socket.once('error', (error) => { clearTimeout(timeout); reject(error) });
      });
    } catch (error) { console.warn('[RemoteSupport] tool host connection failed:', error); this.scheduleReconnect() }
    finally { this.starting = false }
  }

  /** Send a ping every PING_INTERVAL_MS; terminate the socket if no pong answers within PONG_TIMEOUT_MS. */
  private startHeartbeat(socket: WebSocket) {
    this.teardownHeartbeat();
    this.pingTimer = setInterval(() => {
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
      try { socket.send(JSON.stringify({ type: 'ping' })) } catch { /* send failure; pong timeout below will force a reconnect */ }
      if (this.pongTimeout) clearTimeout(this.pongTimeout);
      this.pongTimeout = setTimeout(() => {
        if (this.socket !== socket) return;
        console.warn('[RemoteSupport] ping timeout — terminating socket');
        socket.terminate();
      }, PONG_TIMEOUT_MS);
      this.pongTimeout.unref?.();
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  private teardownHeartbeat() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimeout) clearTimeout(this.pongTimeout);
    this.pingTimer = undefined; this.pongTimeout = undefined;
  }

  private attachSocket(socket: WebSocket, grant: NonNullable<SupportState['remote']['grant']>) {
    socket.on('message', data => {
      if (this.socket !== socket) return;
      if (!this.isCurrentGrant(grant)) { socket.close(); return; }
      void this.onSocketFrame(String(data), socket, grant);
    });
    socket.on('close', (code, reason) => {
      if (this.socket !== socket) return;
      console.info(`[RemoteSupport] socket closed code=${ code } reason=${ reason?.toString().slice(0, 200) || '' }`);
      this.socket = undefined; this.teardownHeartbeat(); this.scheduleReconnect();
    });
    socket.on('error', error => {
      console.warn('[RemoteSupport] support tool socket error:', error);
      if (this.socket !== socket) return;
      this.socket = undefined; this.teardownHeartbeat(); this.scheduleReconnect();
    });
  }

  private scheduleReconnect() {
    if (this.reconnect || !this.state().remote.grant) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(this.reconnectAttempt++, 5));
    console.info(`[RemoteSupport] reconnect scheduled in ${ delay }ms`);
    this.reconnect = setTimeout(() => { this.reconnect = undefined; void this.restore() }, delay);
    this.reconnect.unref?.();
  }

  /** powerMonitor 'resume' / network-online: reconnect immediately instead of waiting on the ping/pong watchdog. */
  handleResume(): void {
    if (!this.state().remote.grant || this.socket?.readyState === WebSocket.OPEN) return;
    console.info('[RemoteSupport] system resumed — reconnecting support channel');
    this.reconnectAttempt = 0;
    if (this.reconnect) { clearTimeout(this.reconnect); this.reconnect = undefined }
    void this.restore();
  }

  private async onSocketFrame(raw: string, socket: WebSocket, grant: NonNullable<SupportState['remote']['grant']>) {
    let frame: any;
    try { frame = JSON.parse(raw) } catch { return }
    if (frame.type === 'pong') { this.lastPongAt = Date.now(); if (this.pongTimeout) { clearTimeout(this.pongTimeout); this.pongTimeout = undefined } return }
    if (frame.type === 'support/activity') return;
    if (frame.type !== 'rpc' || typeof frame.id !== 'string') return;
    const rpc = frame as SupportRpcFrame;
    // Workers #205 sends the JSON-RPC under envelope.body; tolerate envelope
    // itself being the JSON-RPC for older Workers.
    const body = rpc.envelope?.body ?? rpc.envelope;
    console.info(`[RemoteSupport] frame received type=rpc id=${ frame.id } tool=${ body?.params?.name || 'n/a' }`);
    if (body?.method === 'initialize') { this.reply(frame.id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'sulla-desktop-support', version: app.getVersion() } }); return }
    if (body?.method === 'ping') { this.reply(frame.id, {}); return }
    if (body?.method === 'tools/list') { this.reply(frame.id, { tools: TOOLS.map(({ mutates: _mutates, ...tool }) => tool) }); return }
    if (body?.method !== 'tools/call' || !body.params?.name) { this.replyError(frame.id, -32601, 'Method not found'); return }
    if (this.state().remote.status !== 'connected' || !this.isCurrentGrant(grant)) { this.replyError(frame.id, -32003, 'No active local support grant'); return }
    if (!rpc.support || rpc.support.sessionId !== grant.sessionId || rpc.support.tool !== body.params.name) { this.replyError(frame.id, -32003, 'Support authorization metadata does not match the local grant'); return }
    const started = Date.now(); persistActivity(rpc.support.eventId, body.params.name, body.params.arguments);
    try {
      const result = await this.callTool(body.params.name, body.params.arguments);
      finishActivity(rpc.support.eventId, result.isError ? 'tool_error' : 'succeeded', started, result.content.map(part => part.text).join('\n')); if (this.socket === socket && this.isCurrentGrant(grant)) this.reply(frame.id, result);
    } catch (error) {
      const message = redacted(error instanceof Error ? error.message : String(error));
      finishActivity(rpc.support.eventId, 'tool_error', started, message); if (this.socket === socket && this.isCurrentGrant(grant)) this.reply(frame.id, textResult({ error: message }, true));
    }
  }

  private reply(id: string, result: unknown) {
    const ok = !(result && typeof result === 'object' && (result as JsonObject).isError === true);
    console.info(`[RemoteSupport] reply sent id=${ id } ok=${ ok }`);
    this.socket?.send(JSON.stringify({ type: 'rpc_result', id, result }));
  }
  private replyError(id: string, code: number, message: string) {
    console.info(`[RemoteSupport] reply sent id=${ id } ok=false`);
    this.socket?.send(JSON.stringify({ type: 'rpc_result', id, error: { code, message } }));
  }

  private runtimeRequired(): Runtime {
    if (!this.runtime || !['STARTED', 'DISABLED', 'started', 'disabled'].includes(String(this.runtime.state))) throw new Error('The Sulla runtime is offline.');
    return this.runtime;
  }

  private async vm(...command: string[]): Promise<string> { return this.runtimeRequired().executor.execCommand({ capture: true, expectFailure: true }, ...command) }
  private async sullaContainers(): Promise<Map<string, { image: string; state: string; health: string | null }>> {
    const output = await this.vm('docker', 'ps', '-a', '--filter', 'label=com.docker.compose.project=sulla', '--format', '{{json .}}');
    const result = new Map<string, { image: string; state: string; health: string | null }>();
    for (const line of output.split('\n').filter(Boolean)) {
      try { const row = JSON.parse(line); const name = String(row.Names || row.Name || ''); if (CONTAINER_NAME.test(name)) result.set(name, { image: String(row.Image || ''), state: String(row.State || row.Status || 'unknown').toLowerCase(), health: row.Health ? String(row.Health) : null }) } catch { /* ignore malformed engine rows */ }
    }
    return result;
  }
  private async requireContainer(name: unknown) {
    if (typeof name !== 'string' || !CONTAINER_NAME.test(name)) throw new Error('Invalid Sulla container name.');
    const containers = await this.sullaContainers();
    if (!containers.has(name)) throw new Error('Unknown or non-Sulla container.');
    return { name, containers };
  }

  private async callTool(name: string, raw: unknown): Promise<ToolResult> {
    if (!TOOLS.some(tool => tool.name === name)) throw new Error('Tool is not in the support allowlist.');
    if (name === 'support.runtime.status') { exactKeys(raw, []); return textResult({status:this.runtimeHealth(),state:String(this.runtime?.state??'unavailable')}) }
    if (name === 'support.runtime.restart') {
      exactKeys(raw, []); if(!this.runtime) return textResult({restarted:false,status:'offline',error:'The runtime controller is unavailable.'},true);
      const { getSettings } = require('@pkg/config/settingsImpl');
      await this.runtime.stop(); await this.runtime.start(getSettings()); return textResult({restarted:true,status:this.runtimeHealth(),state:String(this.runtime.state)});
    }
    if (name === 'support.runtime.exec') {
      const args = exactKeys(raw, ['command', 'cwd', 'timeoutSec']);
      if (typeof args.command !== 'string' || !args.command.length || Buffer.byteLength(args.command, 'utf8') > 8 * 1024) throw new Error('Command must contain 1 byte to 8 KiB.');
      if (args.cwd !== undefined && (typeof args.cwd !== 'string' || !args.cwd.length || args.cwd.length > 512)) throw new Error('Working directory must contain 1 to 512 characters.');
      const timeoutSec = integer(args.timeoutSec, 60, 1, 600);
      return textResult(await this.execRuntimeCommand(args.command, args.cwd as string | undefined, timeoutSec));
    }
    if (name === 'support.logs.tail') {
      const args = exactKeys(raw, ['source', 'lines']); const source = args.source; const lines = integer(args.lines, 200, 1, 2000);
      if (!['app', 'runtime', 'containers', 'ai'].includes(String(source))) throw new Error('Invalid log source.');
      let text = '';
      if (source === 'app') text = this.appLogTail(lines);
      else if (source === 'containers') text = await this.vm('docker', 'compose', '-p', 'sulla', 'logs', '--tail', String(lines), '--no-color');
      else if (source === 'runtime') text = await this.vm('journalctl', '--no-pager', '-n', String(lines), '-u', 'sulla*');
      else text = await this.vm('docker', 'compose', '-p', 'sulla', 'logs', '--tail', String(lines), '--no-color', 'agent');
      const output = redacted(text).split('\n').filter(Boolean).slice(-lines).map(message => ({ at: null, level: null, message: message.slice(0, 4000) }));
      return textResult({ source, lines: output, truncated: output.length >= lines });
    }
    if (name === 'support.diagnostics.snapshot') {
      exactKeys(raw, []); const runtime = this.runtimeRequired();
      const [memoryMiB, meminfo, disk, containers] = await Promise.all([runtime.memory, this.vm('cat', '/proc/meminfo'), this.vm('df', '-B1', '--output=size,avail', '/'), this.sullaContainers()]);
      const available = Number(meminfo.match(/^MemAvailable:\s+(\d+)/m)?.[1] || 0) * 1024;
      const diskRow = disk.trim().split('\n').at(-1)?.trim().split(/\s+/) || [];
      return textResult({ appVersion: app.getVersion(), runtimeVersion: null, os: { platform: 'linux', release: 'runtime-vm', arch: process.arch }, ram: { totalBytes: memoryMiB * 1024 * 1024, availableBytes: available }, disk: { totalBytes: Number(diskRow[0] || 0), availableBytes: Number(diskRow[1] || 0) }, runtime: { status: this.runtimeHealth(), detail: null }, ai: [], recentErrors: [], containers: containers.size });
    }
    if (name === 'support.containers.list') {
      exactKeys(raw, []); const containers = await this.sullaContainers();
      return textResult({ containers: [...containers].map(([containerName, item]) => ({ name: containerName, image: item.image, state: /up|running/.test(item.state) ? 'running' : /restart/.test(item.state) ? 'restarting' : /exit|stop/.test(item.state) ? 'stopped' : 'error', health: item.health, memoryLimitBytes: null })) });
    }
    if (name === 'support.containers.restart' || name === 'support.container.restart') {
      const args = exactKeys(raw, ['name']); const { name: container } = await this.requireContainer(args.name); await this.vm('docker', 'restart', container); const current = await this.sullaContainers();
      return textResult({ name: container, restarted: true, state: current.get(container)?.state || 'unknown' });
    }
    if (name === 'support.containers.logs') {
      const args = exactKeys(raw, ['name', 'lines']); const lines = integer(args.lines, 200, 1, 2000); const { name: container } = await this.requireContainer(args.name);
      const output = redacted(await this.vm('docker', 'logs', '--tail', String(lines), '--timestamps', container)).split('\n').filter(Boolean).slice(-lines).map(message => ({ at: null, message: message.slice(0, 4000) }));
      return textResult({ name: container, lines: output, truncated: output.length >= lines });
    }
    if (name === 'support.containers.set_memory_limit') {
      const args = exactKeys(raw, ['name', 'memoryMiB']); const memoryMiB = integer(args.memoryMiB, 0, 256, 8192); const { name: container } = await this.requireContainer(args.name); const vmMemory = await this.runtimeRequired().memory;
      if (memoryMiB > Math.floor(vmMemory * 0.75)) throw new Error('The limit exceeds 75% of Sulla runtime memory.');
      const previousRaw = await this.vm('docker', 'inspect', '--format', '{{.HostConfig.Memory}}', container); const previousBytes = Number(previousRaw.trim()) || 0;
      await this.vm('docker', 'update', '--memory', `${ memoryMiB }m`, container);
      return textResult({ name: container, previousMemoryMiB: previousBytes ? Math.round(previousBytes / 1048576) : null, memoryMiB, restartRequired: false });
    }
    if (name === 'support.ai.retry_connection') {
      const args = exactKeys(raw, ['provider']); if (typeof args.provider !== 'string' || !PROVIDER.test(args.provider) || !AI_PROVIDERS.has(args.provider.toLowerCase())) throw new Error('Unknown AI provider.');
      const containers=await this.sullaContainers(), agent=[...containers.keys()].find(container=>/(^|[_-])agent($|[_-])/.test(container));
      const retried=!!agent; if(agent)await this.vm('docker','restart',agent);
      return textResult({ provider: args.provider, status: retried ? 'connected' : 'error', error: retried ? null : 'No retryable Sulla service has that name.' });
    }
    if (name === 'support.update.set_channel') {
      const args = exactKeys(raw, ['channel', 'pinnedVersion']); if (!['lts', 'nightly'].includes(String(args.channel))) throw new Error('Invalid update channel.');
      if (args.pinnedVersion !== undefined && args.pinnedVersion !== null && (typeof args.pinnedVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(args.pinnedVersion))) throw new Error('Invalid pinned semantic version.');
      const previousChannel = supportUpdateBridge.status().channel; const state = await supportUpdateBridge.setChannel(args.channel as 'lts' | 'nightly', { pinnedVersion: args.pinnedVersion as string | undefined, setBy: 'support' });
      return textResult({ channel: state.channel, pinnedVersion: state.pinnedVersion || null, previousChannel });
    }
    if (name === 'support.update.check_and_install') {
      exactKeys(raw, []); try { const state = await supportUpdateBridge.checkAndInstall(); return textResult({ status: state.phase === 'not-available' ? 'up_to_date' : state.phase === 'downloading' ? 'downloading' : state.phase === 'downloaded' ? 'restart_pending' : state.phase === 'error' ? 'error' : 'installing', version: state.availableVersion || null, error: state.error || null }) } catch (error) { return textResult({ status: 'error', version: null, error: redacted(error instanceof Error ? error.message : String(error)) }) }
    }
    if (name === 'support.update.status') {
      exactKeys(raw, []); const status = supportUpdateBridge.status(); return textResult({ channel: status.channel, pinnedVersion: status.pinnedVersion || null, currentVersion: status.currentVersion, availableVersion: status.available || null, status: status.status, lastCheckedAt: null, error: status.error || null, lastUpdateResult: status.lastUpdateResult || null });
    }
    throw new Error('Tool is not in the support allowlist.');
  }

  private async execRuntimeCommand(command: string, cwd: string | undefined, timeoutSec: number): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; truncated: boolean }> {
    const child = this.runtimeRequired().executor.spawn({ ...(cwd ? { cwd } : {}) }, 'sh', '-lc', command);
    let stdout = ''; let stderr = ''; let capturedBytes = 0; let truncated = false; let timedOut = false; let settled = false;
    const append = (target: 'stdout' | 'stderr', chunk: unknown) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = Math.max(0, MAX_EXEC_OUTPUT_BYTES - capturedBytes);
      const accepted = buffer.subarray(0, remaining).toString('utf8');
      if (target === 'stdout') stdout += accepted; else stderr += accepted;
      capturedBytes += Math.min(buffer.length, remaining); if (buffer.length > remaining) truncated = true;
    };
    child.stdout?.on('data', chunk => append('stdout', chunk)); child.stderr?.on('data', chunk => append('stderr', chunk));
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutSec * 1000); timer.unref?.();
      const finish = (exitCode: number | null) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ stdout, stderr, exitCode, timedOut, truncated }); };
      child.once('close', code => finish(code)); child.once('error', (error) => { if (settled) return; settled = true; clearTimeout(timer); reject(error) });
    });
  }

  private appLogTail(lines: number): string {
    const names = ['background.log', 'main.log', 'agent.log'];
    return names.flatMap((name) => { try { return fs.readFileSync(path.join(paths.logs, name), 'utf8').split('\n').slice(-lines) } catch { return [] } }).slice(-lines).join('\n');
  }

  private runtimeHealth(): 'healthy' | 'degraded' | 'offline' {
    if (!this.runtime) return 'offline';
    return ['STARTED', 'DISABLED', 'started', 'disabled'].includes(String(this.runtime.state)) ? 'healthy' : 'degraded';
  }

  private async reportDeviceStatus() {
    const remote = this.state().remote; if (!remote.sessionId || !remote.grant || !this.isCurrentGrant(remote.grant)) return;
    const deviceId=remote.grant.deviceId; const deviceName=require('node:os').hostname() || 'Sulla Desktop';
    await jsonCloud('POST', `/support/sessions/${ encodeURIComponent(remote.sessionId) }/device-status`, { deviceId, appVersion: app.getVersion(), updateChannel: supportUpdateBridge.status().channel, runtimeHealth: this.runtimeHealth(), deviceName }, undefined, deviceId);
  }
}

export const remoteSupportService = new RemoteSupportService();

export function configureRemoteSupportRuntime(runtime: Runtime) { remoteSupportService.configureRuntime(runtime) }
export function startRemoteSupport() {
  ipcMain.handle('support:remote-banner-state', event => {
    if (!agentWindowsApi().isAgentWebContents(event.sender)) throw new Error('Support status is only available from the main Sulla window.');
    return remoteSupportService.state().remote;
  });
  ipcMain.handle('support:remote-banner-end', event => {
    if (!agentWindowsApi().isAgentWebContents(event.sender)) throw new Error('Support access can only be ended from the main Sulla window.');
    return remoteSupportService.end();
  });
  ipcMain.handle('support:remote-channel-status', () => remoteSupportService.channelStatus());
  remoteSupportService.start();
}
