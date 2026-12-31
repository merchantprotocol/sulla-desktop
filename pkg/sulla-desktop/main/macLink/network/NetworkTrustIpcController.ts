// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';

import {
  NetworkTrustChannels,
  type NetworkTrustAnswer,
  type NetworkTrustAnswerResult,
  type NetworkTrustQuestion,
} from '../../../shared/macLinkNetworkTrust';
import type { NetworkTrustGate } from './NetworkTrustGate';

/** Secure renderer IPC for the trusted-network prompt (question push, answer invoke). */
export class NetworkTrustIpcController {
  private registered = false;
  private unsubscribeQuestion: (() => void) | null = null;
  private readonly loadingWindows = new Map<WebContents, () => void>();
  private readonly onBrowserWindowCreated = (_event: unknown, window: BrowserWindow): void => this.watchWindow(window);

  constructor(private readonly gate: NetworkTrustGate) {}

  register(): void {
    if (this.registered) return;
    this.registered = true;
    this.unsubscribeQuestion = this.gate.on('trust-question', question => this.broadcastQuestion(question));
    app.on('browser-window-created', this.onBrowserWindowCreated);
    for (const window of BrowserWindow.getAllWindows()) this.watchWindow(window);
    ipcMain.removeHandler(NetworkTrustChannels.answer);
    ipcMain.handle(NetworkTrustChannels.answer, async(event, input: unknown): Promise<NetworkTrustAnswerResult> => {
      this.requireTrusted(event);
      const answer = this.parseAnswer(input);
      return { ok: answer ? await this.gate.answer(answer) : false };
    });
  }

  unregister(): void {
    if (!this.registered) return;
    this.registered = false;
    this.unsubscribeQuestion?.();
    this.unsubscribeQuestion = null;
    app.removeListener('browser-window-created', this.onBrowserWindowCreated);
    for (const [contents, listener] of this.loadingWindows) contents.removeListener('did-finish-load', listener);
    this.loadingWindows.clear();
    ipcMain.removeHandler(NetworkTrustChannels.answer);
  }

  private parseAnswer(input: unknown): NetworkTrustAnswer | null {
    if (!input || typeof input !== 'object') return null;
    const answer = input as Record<string, unknown>;
    if (typeof answer.key !== 'string' || !answer.key.trim()) return null;
    if (answer.decision !== 'trusted' && answer.decision !== 'not-now' && answer.decision !== 'public') return null;
    return { key: answer.key, decision: answer.decision };
  }

  private requireTrusted(event: IpcMainInvokeEvent): void {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || event.senderFrame !== event.sender.mainFrame || !/^(file:|app:)/.test(event.senderFrame?.url ?? '')) {
      throw new Error('Untrusted network trust IPC sender.');
    }
  }

  private broadcastQuestion(question: NetworkTrustQuestion): void {
    if (this.gate.currentQuestion()?.key !== question.key) return;
    for (const window of BrowserWindow.getAllWindows()) {
      this.sendQuestion(window, question);
    }
  }

  private watchWindow(window: BrowserWindow): void {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    const contents = window.webContents;
    if (this.loadingWindows.has(contents)) return;
    if (!contents.isLoading() && this.isApplicationUrl(window.webContents.getURL())) {
      const question = this.gate.currentQuestion();
      if (question) this.sendQuestion(window, question);
      return;
    }

    const onFinished = (): void => {
      contents.removeListener('did-finish-load', onFinished);
      this.loadingWindows.delete(contents);
      const question = this.gate.currentQuestion();
      if (question) this.sendQuestion(window, question);
    };
    this.loadingWindows.set(contents, onFinished);
    contents.once('did-finish-load', onFinished);
  }

  private sendQuestion(window: BrowserWindow, question: NetworkTrustQuestion): void {
    if (window.isDestroyed() || window.webContents.isDestroyed() || !this.isApplicationUrl(window.webContents.getURL())) return;
    if (this.gate.currentQuestion()?.key !== question.key) return;
    window.webContents.send(NetworkTrustChannels.question, { ...question });
  }

  private isApplicationUrl(url: string): boolean {
    return /^(file:|app:)/.test(url);
  }
}
