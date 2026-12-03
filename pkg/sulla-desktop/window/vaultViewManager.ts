// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Logging from '@pkg/utils/logging';
import type { WebContentsView } from 'electron';

import { VaultOpenSignal } from './VaultOpenSignal';
import type { WindowOverlayLayer } from './WindowOverlayLayers';
import { VaultRendererFactory, type CreatedVaultView } from './VaultRendererFactory';
import { VaultViewDisposer } from './VaultViewDisposer';
import { VaultViewPlacement } from './VaultViewPlacement';
import { VaultViewTarget } from './VaultViewTarget';
import { VaultViewTheme } from './VaultViewTheme';
import type { VaultOpenTimings, VaultTabHost, VaultViewExitReason, VaultViewReservation, VaultWindowState } from './vaultViewTypes';

export type { VaultViewReservation } from './vaultViewTypes';

const console = Logging.sulla;
export const VAULT_VIEW_KEEP_ALIVE_MS = 5 * 60_000;

/** Dedicated human-only vault view. It is never registered as a browser tab. */
export class VaultViewManager implements WindowOverlayLayer {
  private readonly windows = new Map<number, VaultWindowState>();

  constructor(
    private readonly target: VaultViewTarget = new VaultViewTarget(),
    private readonly theme: VaultViewTheme = new VaultViewTheme(),
    private readonly placement: VaultViewPlacement = new VaultViewPlacement(),
    private readonly disposer: VaultViewDisposer = new VaultViewDisposer(),
  ) {}

  private stateFor(window: Electron.BrowserWindow): VaultWindowState {
    let state = this.windows.get(window.id);
    if (!state) {
      state = {
        view: null, bounds: null, hostBounds: undefined, hostCleanup: null, attached: false, ready: false,
        isolatedSession: null, preparedView: null, preparingView: null,
        ownerId: null, attachedOwnerId: null, generation: 0, window, themeCss: '',
        themeKey: null, themeUpdate: Promise.resolve(), keepAliveTimer: null, expiryTimer: null,
        sessionExpiresAt: null, targetUrl: null, loadGeneration: null,
      };
      this.windows.set(window.id, state);
      window.once('closed', () => { this.destroyWindow(window.id) });
    }
    return state;
  }

  reserve(window: Electron.BrowserWindow, ownerId: string): VaultViewReservation {
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(ownerId)) throw new Error('Invalid vault view owner');
    const state = this.stateFor(window);
    state.ownerId = ownerId;
    state.generation += 1;
    this.clearKeepAlive(state);
    if (state.sessionExpiresAt !== null && state.sessionExpiresAt <= Date.now()) {
      if (state.expiryTimer) clearTimeout(state.expiryTimer);
      state.expiryTimer = null;
    }
    this.clearPlacement(state);
    return { ownerId, windowId: window.id, generation: state.generation };
  }

  isCurrent(reservation: VaultViewReservation): boolean {
    const state = this.windows.get(reservation.windowId);
    return !!state && state.ownerId === reservation.ownerId && state.generation === reservation.generation;
  }

  /**
   * True only when this owner's vault UI finished loading and is on screen, or is
   * parked solely because its tab host is hidden (it re-attaches with the host).
   * A reserved view that is still loading does not count: the page keeps its
   * watchdog and Retry until the vault is really showing.
   */
  hasOwnerView(window: Electron.BrowserWindow, ownerId: string): boolean {
    const state = this.windows.get(window.id);
    if (!state || state.attachedOwnerId !== ownerId || !state.ready) return false;
    if (!state.view || state.view.webContents.isDestroyed()) return false;
    return state.attached || state.hostBounds === null;
  }

  hasActiveOwner(): boolean {
    return [...this.windows.values()].some(state => state.ownerId !== null);
  }

  async show(
    reservation: VaultViewReservation,
    window: Electron.BrowserWindow,
    url: string,
    bounds: Electron.Rectangle,
    host?: VaultTabHost,
    theme?: unknown,
    preparedView?: CreatedVaultView | null,
    timings?: VaultOpenTimings,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const requestedAt = performance.now();
    const step = new VaultOpenSignal(signal);
    if (!this.isCurrent(reservation)) {
      this.logOpenExit('reservation stale before view show', requestedAt);
      this.discardPreparedView(preparedView ?? null);
      return false;
    }
    let target: URL;
    let placement: Electron.Rectangle;
    const state = this.windows.get(reservation.windowId);
    try {
      target = this.target.validateUrl(url);
      placement = this.target.validateBounds(bounds);
      if (!state || state.window !== window || window.isDestroyed()) throw new Error('Vault parent window is unavailable');
    } catch (error) {
      // The prepared renderer and its session are not adopted yet; nothing else would close them.
      this.logOpenExit('view validation failed', requestedAt);
      this.discardPreparedView(preparedView ?? null);
      throw error;
    }
    state.themeCss = this.theme.cssOrUnthemed(theme, 'open');
    const startedAt = performance.now();
    if (!state.view || state.view.webContents.isDestroyed() || !state.isolatedSession) {
      let created = preparedView ?? state.preparedView;
      if (!created) {
        const creating = this.createView(window);
        try {
          created = await step.whileActive(creating);
        } catch (error) {
          if (!step.aborted) throw error;
          // Nobody will adopt this renderer; close it whenever the factory finishes.
          creating.then(late => this.disposer.discardCreated(late), () => undefined);
          this.logOpenExit('open aborted during view creation', startedAt);
          return false;
        }
      }
      if (!this.isCurrent(reservation)) {
        this.logOpenExit('reservation superseded during view creation', startedAt);
        if (state.preparedView !== created) this.disposer.discardCreated(created);
        return false;
      }
      if (state.preparedView === created) state.preparedView = null;
      state.view = created.view;
      state.isolatedSession = created.session;
      state.targetUrl = null;
      const { view } = created;
      view.webContents.on('dom-ready', () => {
        if (state.view !== view) return;
        state.themeKey = null;
        void this.theme.paint(state, view);
      });
    } else {
      this.discardPreparedView(preparedView ?? null);
    }

    const view = state.view;
    const oldTarget = state.targetUrl ? new URL(state.targetUrl) : null;
    const sessionExpired = state.sessionExpiresAt !== null && state.sessionExpiresAt <= Date.now();
    const targetChanged = sessionExpired || !oldTarget || !this.target.samePage(oldTarget, target);
    const dispose = host?.onDisposed(() => this.destroyOwner(reservation.ownerId, window));
    if (host && !dispose) {
      this.logOpenExit('tab host disposed before attachment', startedAt);
      this.destroyOwner(reservation.ownerId, window);
      return false;
    }

    state.attachedOwnerId = reservation.ownerId;
    state.bounds = placement;
    if (host) {
      const unsubscribe = host.observeLayout((hostBounds, raised) => {
        if (!this.isCurrent(reservation)) return;
        state.hostBounds = hostBounds;
        this.placement.place(state, raised);
      });
      state.hostCleanup = () => { unsubscribe(); dispose?.() };
    }

    const loadStartedAt = performance.now();
    let loadSettled = !targetChanged;
    state.loadGeneration = reservation.generation;
    try {
      const previousPaint = state.themeUpdate;
      if (targetChanged) await step.whileActive(view.webContents.loadURL(target.toString()));
      loadSettled = true;
      if (!this.isCurrent(reservation)) {
        this.logOpenExit('reservation superseded while loading vault UI', startedAt);
        return false;
      }
      state.targetUrl = target.toString();
      await step.whileActive(state.themeUpdate === previousPaint ? this.theme.paint(state, view) : state.themeUpdate);
    } catch (error) {
      if (step.aborted) {
        if (!loadSettled) this.discardAbandonedLoad(state, view, reservation.generation);
        this.logOpenExit('open aborted while loading vault UI', startedAt);
        return false;
      }
      if (!this.isCurrent(reservation)) {
        this.logOpenExit('reservation superseded after view load failure', startedAt);
        return false;
      }
      this.destroyOwner(reservation.ownerId, window);
      throw error;
    }

    if (step.aborted || !this.isCurrent(reservation)) {
      this.logOpenExit('reservation superseded before view attach', startedAt);
      return false;
    }
    state.ready = true;
    this.placement.place(state);
    const loadURLMs = Math.round(performance.now() - loadStartedAt);
    timings?.onLoadURLComplete?.(loadURLMs);
    console.info(`[VaultView] open timing waitUntilStarted=${timings?.waitUntilStartedMs ?? 0}ms createHumanSession=${timings?.createHumanSessionMs ?? 0}ms createView=${timings?.createViewMs ?? Math.round(loadStartedAt - startedAt)}ms loadURL=${loadURLMs}ms total=${Math.round(performance.now() - (timings?.requestedAt ?? startedAt))}ms`);
    return true;
  }

  /**
   * An aborted open left `view` mid-navigation. Its page state is unknown (it may have
   * consumed a one-time grant), so close it rather than keep it for reuse. A newer open
   * that already took the view over owns it, and is left alone.
   */
  private discardAbandonedLoad(state: VaultWindowState, view: WebContentsView, generation: number): void {
    if (state.view !== view || state.loadGeneration !== generation) return;
    this.placement.detach(state);
    state.view = null;
    state.targetUrl = null;
    state.themeKey = null;
    state.loadGeneration = null;
    if (!view.webContents.isDestroyed()) view.webContents.close();
    this.disposer.clearSessionStorage(state.isolatedSession, 'abandoned view');
    state.isolatedSession = null;
  }

  /** Prepare one isolated renderer per window while the IPC layer creates its human session. */
  async prepareView(window: Electron.BrowserWindow): Promise<void> {
    const state = this.stateFor(window);
    if (state.view && !state.view.webContents.isDestroyed() && state.isolatedSession) return;
    if (state.preparedView) return;
    if (state.preparingView) return state.preparingView;

    let preparing: Promise<void>;
    preparing = this.createView(window).then(created => {
      if (state.preparingView !== preparing || state.ownerId === null || window.isDestroyed()) {
        this.disposer.discardCreated(created);
        return;
      }
      state.preparedView = created;
    }).finally(() => {
      if (state.preparingView === preparing) state.preparingView = null;
    });
    state.preparingView = preparing;
    return preparing;
  }

  discardPreparedView(created: CreatedVaultView | null): void {
    if (created) this.disposer.discardCreated(created);
  }

  async setTheme(ownerId: string, theme: unknown, window: Electron.BrowserWindow): Promise<void> {
    const state = this.windows.get(window.id);
    if (state?.ownerId !== ownerId) return;
    const css = this.theme.cssOrUnthemed(theme, 'update');
    state.themeCss = css;
    if (state.view) await this.theme.apply(state, state.view);
  }

  setBounds(ownerId: string, bounds: Electron.Rectangle, window: Electron.BrowserWindow): void {
    const state = this.windows.get(window.id);
    if (state?.attachedOwnerId !== ownerId) return;
    state.bounds = this.target.validateBounds(bounds);
    this.placement.place(state);
  }

  /** Browser page views re-take the top on focus, resize and new tabs; an open vault view goes back above them. */
  raiseIfOpen(window: Electron.BrowserWindow): void {
    const state = this.windows.get(window.id);
    if (!state?.attached || !state.view || state.view.webContents.isDestroyed() || window.isDestroyed()) return;
    window.contentView.addChildView(state.view);
  }

  hide(ownerId: string, window: Electron.BrowserWindow): boolean {
    const state = this.windows.get(window.id);
    if (!state) return false;
    let released = false;
    if (state.ownerId === ownerId) {
      state.ownerId = null;
      state.generation += 1;
      // Let a retry start a fresh renderer even if the stale factory promise never settles.
      state.preparingView = null;
      released = true;
      if (!state.view && state.preparedView) {
        this.disposer.discardCreated(state.preparedView);
        state.preparedView = null;
      }
    }
    if (state.attachedOwnerId === ownerId) {
      this.clearPlacement(state);
      this.clearKeepAlive(state);
      state.keepAliveTimer = setTimeout(() => this.releaseAttachedView(state), VAULT_VIEW_KEEP_ALIVE_MS);
      released = true;
    }
    return released;
  }

  destroyOwner(ownerId: string, window: Electron.BrowserWindow): boolean {
    const state = this.windows.get(window.id);
    if (!state || (state.ownerId !== ownerId && state.attachedOwnerId !== ownerId)) return false;
    state.ownerId = null;
    state.generation += 1;
    this.releaseAttachedView(state);
    return true;
  }

  private clearPlacement(state: VaultWindowState): void {
    state.hostCleanup?.();
    state.hostCleanup = null;
    this.placement.detach(state);
    state.ready = false;
    state.bounds = null;
    state.hostBounds = undefined;
    state.attachedOwnerId = null;
  }

  private clearKeepAlive(state: VaultWindowState): void {
    if (state.keepAliveTimer) clearTimeout(state.keepAliveTimer);
    state.keepAliveTimer = null;
  }

  private releaseAttachedView(state: VaultWindowState): void {
    this.clearKeepAlive(state);
    if (state.expiryTimer) clearTimeout(state.expiryTimer);
    state.expiryTimer = null;
    this.clearPlacement(state);
    state.preparingView = null;
    if (state.view && !state.view.webContents.isDestroyed()) state.view.webContents.close();
    if (state.preparedView) this.disposer.discardCreated(state.preparedView);
    state.preparedView = null;
    state.view = null;
    state.themeKey = null;
    state.themeCss = '';
    this.disposer.clearSessionStorage(state.isolatedSession, 'released view');
    state.isolatedSession = null;
    state.targetUrl = null;
    state.sessionExpiresAt = null;
    state.ownerId = null;
  }

  setSessionExpiry(windowId: number, expiresAt: number | string): void {
    const state = this.windows.get(windowId);
    const expiry = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
    if (!state || !Number.isFinite(expiry)) return;
    if (state.sessionExpiresAt !== null && state.sessionExpiresAt > Date.now()) return;
    if (state.expiryTimer) clearTimeout(state.expiryTimer);
    state.sessionExpiresAt = expiry;
    state.expiryTimer = setTimeout(() => this.releaseAttachedView(state), Math.max(0, expiry - Date.now()));
  }

  destroy(): void {
    for (const state of this.windows.values()) {
      state.ownerId = null;
      state.generation += 1;
      this.releaseAttachedView(state);
    }
  }

  private destroyWindow(windowId: number): void {
    const state = this.windows.get(windowId);
    if (!state) return;
    state.ownerId = null;
    state.generation += 1;
    this.releaseAttachedView(state);
    this.windows.delete(windowId);
  }

  owns(webContents: Electron.WebContents): boolean { return [...this.windows.values()].some(state => state.view?.webContents === webContents) }

  private createView(window: Electron.BrowserWindow): Promise<CreatedVaultView> {
    return VaultRendererFactory.create(window);
  }

  /** Logs an allowlisted reason and elapsed time only: no view, window or owner ids, URLs or error text. */
  private logOpenExit(reason: VaultViewExitReason, startedAt: number): void {
    console.info(`[VaultView] manager open cancelled reason=${ reason } elapsedMs=${ Math.max(0, Math.round(performance.now() - startedAt)) }`);
  }
}

export const vaultViewManager = new VaultViewManager();
