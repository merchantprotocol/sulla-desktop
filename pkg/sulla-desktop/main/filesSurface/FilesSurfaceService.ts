// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { app, type BrowserWindow, type Session, type WebContents } from 'electron';

import { AgentScreenshotCapture } from '@pkg/main/browserTabs/AgentScreenshotCapture';
import { AgentViewportPolicy, type AgentViewport } from '@pkg/main/browserTabs/AgentViewportPolicy';
import { DesktopTabScreenshotStore } from '@pkg/main/desktopTabs/DesktopTabScreenshotStore';
import { ParkedViewportEmulation } from '@pkg/main/browserTabs/ParkedViewportEmulation';
import { getActiveAgentWindow, agentWindowRegistry } from '@pkg/window/agentWindows';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

import { FilesSurfaceAsyncGuard } from './FilesSurfaceAsyncGuard';
import { FilesSurfaceSession, type FilesSurfaceModifiers } from './FilesSurfaceSession';
import { FilesSurfaceRendererShim } from './FilesSurfaceRendererShim';

export interface FilesSurfaceTarget {
  fileId:       string;
  path:         string;
  collectionId: string;
}

interface FilesSurfaceRecord {
  id: string;
  callerId: string;
  owner: BrowserWindow;
  session: FilesSurfaceSession;
  idleTimer?: ReturnType<typeof setTimeout>;
  lastAccessAt: number;
}

type SurfaceAction<T> = (session: FilesSurfaceSession) => T | Promise<T>;

/** Owns hidden real-Files renderer lifetimes and enforces per-caller surface custody. */
export class FilesSurfaceService {
  private static readonly MAX_SURFACES_PER_CALLER = 3;
  private static readonly MAX_SURFACES = 8;
  private static instance: FilesSurfaceService | undefined;
  private readonly surfaces = new Map<string, FilesSurfaceRecord>();
  private readonly pendingSurfaces = new Map<string, FilesSurfaceRecord>();
  private shuttingDown = false;
  private readonly viewports = new AgentViewportPolicy();
  private readonly emulation = new ParkedViewportEmulation();
  private readonly screenshots = new AgentScreenshotCapture();
  private readonly screenshotStore = new DesktopTabScreenshotStore();
  private readonly rendererShim = new FilesSurfaceRendererShim();
  private readonly guardedPermissionSessions = new WeakSet<Session>();
  private readonly surfaceContents = new WeakSet<WebContents>();

  constructor(
    private readonly tabs: InternalTabViewManager = InternalTabViewManager.getInstance(),
    private readonly ownerResolver: () => BrowserWindow | null = getActiveAgentWindow,
  ) {
    app.once('will-quit', () => this.closeAll());
  }

  static getInstance(): FilesSurfaceService {
    this.instance ??= new FilesSurfaceService();
    return this.instance;
  }

  /** The service if a surface tool already created it; teardown paths must never construct it. */
  static existingInstance(): FilesSurfaceService | undefined {
    return this.instance;
  }

  async open(callerId: string, target: FilesSurfaceTarget, viewport?: AgentViewport, confirmDefault = false): Promise<Record<string, unknown>> {
    if (this.shuttingDown) throw new Error('Files surface service is shutting down');
    if (!callerId.trim()) throw new Error('Files surface caller identity is missing');
    if (!target?.fileId || !target.path || !target.collectionId) throw new Error('Files surface requires a resolved document file');
    if (typeof confirmDefault !== 'boolean') throw new Error('confirm_default must be a boolean');
    const records = [...this.surfaces.values(), ...this.pendingSurfaces.values()];
    const callerSurfaceCount = records.filter(record => record.callerId === callerId).length;
    if (callerSurfaceCount >= FilesSurfaceService.MAX_SURFACES_PER_CALLER) {
      throw new Error(`A caller may keep at most ${ FilesSurfaceService.MAX_SURFACES_PER_CALLER } Files surfaces open`);
    }
    if (records.length >= FilesSurfaceService.MAX_SURFACES) {
      throw new Error(`The desktop may keep at most ${ FilesSurfaceService.MAX_SURFACES } Files surfaces open`);
    }
    const owner = this.ownerResolver();
    if (!owner || owner.isDestroyed()) throw new Error('Main Sulla Desktop window is not available');
    const windowKey = agentWindowRegistry.windowKeyOf(owner);
    if (!windowKey) throw new Error('Main Sulla Desktop window is not registered');
    const size = this.viewports.validate(viewport ?? { width: 1440, height: 900 });
    const id = randomUUID();
    const title = target.path.split('/').at(-1) || 'Files editor';
    const descriptor = {
      id,
      url: 'about:blank',
      title,
      favicon: '',
      loading: false,
      mode: 'paper',
      documentFile: { fileId: target.fileId, path: target.path, collectionId: target.collectionId },
    };
    const contents = this.tabs.createAgentFilesSurface(owner, id, windowKey, descriptor, size);
    try { this.guardSurfacePermissions(contents) } catch (error) {
      this.tabs.destroy(owner, id);
      throw error;
    }
    this.viewports.set(contents, size);

    let record: FilesSurfaceRecord | undefined;
    const session = new FilesSurfaceSession({
      id, callerId, documentFile: { fileId: target.fileId, path: target.path, collectionId: target.collectionId },
      owner, contents, tabManager: this.tabs, viewports: this.viewports, emulation: this.emulation,
      screenshots: this.screenshots, screenshotStore: this.screenshotStore, shim: this.rendererShim, viewport: size, confirmDefault,
      onTerminated: () => { if (record) this.closeRecord(record); },
    });
    record = { id, callerId, owner, session, lastAccessAt: Date.now() };
    this.pendingSurfaces.set(id, record);
    try {
      await FilesSurfaceAsyncGuard.withTimeout(
        () => session.initialize(),
        45_000,
        'Timed out initializing the Files editor surface',
      );
      if (this.shuttingDown || this.pendingSurfaces.get(id) !== record || owner.isDestroyed()) {
        this.closeRecord(record);
        throw new Error('Files surface closed during initialization');
      }
      this.pendingSurfaces.delete(id);
      this.surfaces.set(id, record);
      this.armIdleClose(record);
      return { surface_id: id, file_id: target.fileId, path: target.path, viewport: { ...size }, hidden: true };
    } catch (error) {
      this.closeRecord(record);
      throw error;
    }
  }

  list(callerId: string): Record<string, unknown>[] {
    const owned = [...this.surfaces.values()].filter(record => record.callerId === callerId);
    return owned
      .sort((left, right) => right.lastAccessAt - left.lastAccessAt)
      .map(({ id, session, lastAccessAt }) => ({
        surface_id: id,
        file_id: session.fileId,
        path: session.filePath,
        viewport: session.currentViewport,
        last_accessed_at: lastAccessAt,
      }));
  }

  read(callerId: string, id: string): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.read());
  }

  click(callerId: string, id: string, selector?: string, x?: number, y?: number, clickCount = 1): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.click(selector, x, y, clickCount));
  }

  hover(callerId: string, id: string, selector?: string, x?: number, y?: number): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.hover(selector, x, y));
  }

  type(callerId: string, id: string, text: string): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.type(text));
  }

  press(callerId: string, id: string, key: string, modifiers?: FilesSurfaceModifiers): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.press(key, modifiers));
  }

  copy(callerId: string, id: string): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.copy());
  }

  cut(callerId: string, id: string): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.cut());
  }

  paste(callerId: string, id: string): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.paste());
  }

  clipboardSet(callerId: string, id: string, data: Record<string, string>): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.clipboardSet(data));
  }

  clipboardGet(callerId: string, id: string): Promise<Record<string, string>> {
    return this.run(callerId, id, session => session.clipboardGet());
  }

  setValue(callerId: string, id: string, selector: string, value: string): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.setValue(selector, value));
  }

  dialogs(callerId: string, id: string): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.dialogs());
  }

  setConfirmDefault(callerId: string, id: string, value: boolean): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.setConfirmDefault(value));
  }

  screenshot(callerId: string, id: string, viewport?: AgentViewport): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.screenshot(viewport));
  }

  setViewport(callerId: string, id: string, viewport: AgentViewport): Promise<AgentViewport> {
    return this.run(callerId, id, session => session.setViewport(viewport));
  }

  close(callerId: string, id: string): { closed: true; surface_id: string } {
    const record = this.require(callerId, id);
    this.closeRecord(record);
    return { closed: true, surface_id: id };
  }

  closeCaller(callerId: string): number {
    if (!callerId.trim()) return 0;
    const owned = [...this.surfaces.values(), ...this.pendingSurfaces.values()].filter(record => record.callerId === callerId);
    for (const record of owned) this.closeRecord(record);
    return owned.length;
  }

  private run<T>(callerId: string, id: string, action: SurfaceAction<T>): Promise<T> {
    const record = this.require(callerId, id);
    record.lastAccessAt = Date.now();
    this.armIdleClose(record);
    return Promise.resolve(action(record.session));
  }

  private require(callerId: string, id: string): FilesSurfaceRecord {
    if (typeof id !== 'string' || !id.trim()) throw new Error('surface_id is required');
    const record = this.surfaces.get(id);
    if (!record || record.callerId !== callerId || record.owner.isDestroyed()) {
      throw new Error('Files surface not found or not owned by this caller');
    }
    return record;
  }

  private armIdleClose(record: FilesSurfaceRecord): void {
    if (record.idleTimer) clearTimeout(record.idleTimer);
    record.idleTimer = setTimeout(() => {
      if (this.surfaces.get(record.id) !== record) return;
      if (record.owner.isDestroyed()) {
        this.closeRecord(record);
        return;
      }
      try { this.close(record.callerId, record.id); } catch { this.releaseRecord(record); }
    }, 30 * 60_000);
    (record.idleTimer as { unref?: () => void }).unref?.();
  }

  private releaseRecord(record: FilesSurfaceRecord): void {
    if (record.idleTimer) clearTimeout(record.idleTimer);
    record.idleTimer = undefined;
    if (this.surfaces.get(record.id) === record) this.surfaces.delete(record.id);
  }

  private closeAll(): void {
    this.shuttingDown = true;
    const records = new Set([...this.surfaces.values(), ...this.pendingSurfaces.values()]);
    for (const record of records) {
      this.closeRecord(record);
    }
  }

  private closeRecord(record: FilesSurfaceRecord): void {
    const active = this.surfaces.get(record.id) === record;
    const pending = this.pendingSurfaces.get(record.id) === record;
    if (!active && !pending) return;
    if (active) this.surfaces.delete(record.id);
    if (pending) this.pendingSurfaces.delete(record.id);
    this.releaseRecord(record);
    try { record.session.dispose(); } finally { this.tabs.destroy(record.owner, record.id); }
  }

  private guardSurfacePermissions(contents: WebContents): void {
    this.surfaceContents.add(contents);
    const session = contents.session;
    if (this.guardedPermissionSessions.has(session)) return;
    this.guardedPermissionSessions.add(session);
    // Internal tabs share Electron's default session, which had no permission
    // handler, so Electron granted requests. Keep that behaviour for every other
    // webContents (Capture Studio mic/camera, voice) and deny every permission,
    // including clipboard, only to hidden agent surfaces.
    session.setPermissionRequestHandler((requester, _permission, callback) => {
      callback(!this.surfaceContents.has(requester));
    });
    session.setPermissionCheckHandler((requester) => !(requester && this.surfaceContents.has(requester)));
    session.on('will-download', (event, item, contents) => {
      if (!contents || !this.surfaceContents.has(contents)) return;
      event.preventDefault();
      item.cancel();
      void this.rendererShim.recordDialog(contents, 'download', item.getFilename(), false);
    });
  }
}
