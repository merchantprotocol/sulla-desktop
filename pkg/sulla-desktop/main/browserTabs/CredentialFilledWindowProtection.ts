// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BrowserWindow, WebContents } from 'electron';

import { WindowContentProtection } from '../WindowContentProtection';
import { CredentialFilledBrowserSurfaces } from './CredentialFilledBrowserSurfaces';
import { CredentialFilledDocumentGuard } from './CredentialFilledDocumentGuard';

interface SurfaceBinding {
  window: BrowserWindow;
  dispose: () => void;
}

/** Native window bindings for browser guests, including popups outside the tab registry. */
export class CredentialFilledWindowProtection {
  private readonly bindings = new Map<WebContents, SurfaceBinding>();

  constructor(
    private readonly protection: WindowContentProtection = WindowContentProtection.processWide(),
    private readonly surfaces: CredentialFilledBrowserSurfaces = new CredentialFilledBrowserSurfaces(),
  ) {}

  bind(contents: WebContents, window: BrowserWindow, attach: () => void = () => {}): void {
    const previous = this.bindings.get(contents);
    if (this.surfaces.isTainted(contents)) this.protection.acquire(window, contents);
    try {
      attach();
    } catch (error) {
      if (previous?.window !== window) this.protection.release(window, contents);
      throw error;
    }
    if (previous?.window === window) return;
    if (previous) {
      this.protection.release(previous.window, contents);
      previous.window = window;
      return;
    }

    const guard = CredentialFilledDocumentGuard.forWebContents(contents);
    const unsubscribe = guard.onCredentialFill(() => this.protectTaintedWindows());
    const destroyed = () => this.unbind(contents);
    contents.once?.('destroyed', destroyed);
    this.bindings.set(contents, { window, dispose: () => {
      unsubscribe();
      contents.removeListener?.('destroyed', destroyed);
    } });
  }

  unbind(contents: WebContents): void {
    const binding = this.bindings.get(contents);
    if (!binding) return;
    this.protection.release(binding.window, contents);
    binding.dispose();
    this.bindings.delete(contents);
  }

  private protectTaintedWindows(): void {
    // A fill can taint already-open native popups anywhere in the opener chain.
    for (const [contents, { window }] of this.bindings) {
      if (this.surfaces.isTainted(contents)) this.protection.acquire(window, contents);
    }
  }
}
