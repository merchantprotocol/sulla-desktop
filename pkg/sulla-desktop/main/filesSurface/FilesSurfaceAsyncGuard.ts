// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WebContents } from 'electron';

/** Serializes a Files surface's renderer work and bounds every awaited bridge call. */
export class FilesSurfaceAsyncGuard {
  private tail: Promise<void> = Promise.resolve();

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const operation = this.tail.then(task);
    this.tail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  static withTimeout<T>(operation: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(label)), timeoutMs);
      (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    });
    return Promise.race([Promise.resolve().then(operation), timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  static sendCommand<T = unknown>(
    contents: WebContents,
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = 12_000,
  ): Promise<T> {
    return this.withTimeout(
      () => contents.debugger.sendCommand(method, params, sessionId) as Promise<T>,
      timeoutMs,
      `Timed out sending Files surface CDP command ${ method }`,
    );
  }

  static executeJavaScript<T = unknown>(contents: WebContents, script: string, timeoutMs = 12_000): Promise<T> {
    return this.withTimeout(
      () => contents.executeJavaScript(script) as Promise<T>,
      timeoutMs,
      'Timed out executing JavaScript in the Files surface',
    );
  }
}
