// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { app, type BrowserWindow } from 'electron';

import { AgentScreenshotCapture } from '@pkg/main/browserTabs/AgentScreenshotCapture';
import { AgentViewportPolicy, type AgentViewport } from '@pkg/main/browserTabs/AgentViewportPolicy';
import { ParkedViewportEmulation } from '@pkg/main/browserTabs/ParkedViewportEmulation';
import { getActiveAgentWindow, agentWindowRegistry } from '@pkg/window/agentWindows';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

import { FilesSurfaceSession, type FilesSurfaceModifiers } from './FilesSurfaceSession';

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
  private static instance: FilesSurfaceService | undefined;
  private readonly surfaces = new Map<string, FilesSurfaceRecord>();
  private readonly viewports = new AgentViewportPolicy();
  private readonly emulation = new ParkedViewportEmulation();
  private readonly screenshots = new AgentScreenshotCapture();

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

  async open(callerId: string, target: FilesSurfaceTarget, viewport?: AgentViewport): Promise<Record<string, unknown>> {
    if (!callerId.trim()) throw new Error('Files surface caller identity is missing');
    if (!target?.fileId || !target.path || !target.collectionId) throw new Error('Files surface requires a resolved document file');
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
    this.viewports.set(contents, size);
    this.emulation.apply(contents, size, true);

    let record: FilesSurfaceRecord | undefined;
    const session = new FilesSurfaceSession(
      id, callerId, target.fileId, target.path, target.collectionId, owner, contents,
      this.tabs, this.viewports, this.emulation, this.screenshots, size,
      () => { if (record) this.releaseRecord(record); },
    );
    record = { id, callerId, owner, session, lastAccessAt: Date.now() };
    this.surfaces.set(id, record);
    this.armIdleClose(record);
    try {
      await session.initialize();
      return { surface_id: id, file_id: target.fileId, path: target.path, viewport: { ...size }, hidden: true };
    } catch (error) {
      try { this.close(callerId, id); } catch { /* the owner window may have closed during renderer startup */ }
      throw error;
    }
  }

  list(callerId: string): Record<string, unknown>[] {
    const owned = [...this.surfaces.values()].filter(record => record.callerId === callerId);
    for (const record of owned) {
      record.lastAccessAt = Date.now();
      this.armIdleClose(record);
    }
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

  click(callerId: string, id: string, selector?: string, x?: number, y?: number): Promise<Record<string, unknown>> {
    return this.run(callerId, id, session => session.click(selector, x, y));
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

  screenshot(callerId: string, id: string, outputPath?: string, viewport?: AgentViewport): Promise<Record<string, unknown>> {
    return this.run(callerId, id, async session => {
      if (viewport) session.setViewport(viewport);
      return session.screenshot(outputPath);
    });
  }

  setViewport(callerId: string, id: string, viewport: AgentViewport): Promise<AgentViewport> {
    return this.run(callerId, id, session => session.setViewport(viewport));
  }

  close(callerId: string, id: string): { closed: true; surface_id: string } {
    const record = this.require(callerId, id);
    this.releaseRecord(record);
    try { record.session.dispose(); } finally { this.tabs.destroy(record.owner, record.id); }
    return { closed: true, surface_id: id };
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
        this.releaseRecord(record);
        record.session.dispose();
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
    for (const record of [...this.surfaces.values()]) {
      this.releaseRecord(record);
      try { record.session.dispose(); } finally { this.tabs.destroy(record.owner, record.id); }
    }
  }
}
