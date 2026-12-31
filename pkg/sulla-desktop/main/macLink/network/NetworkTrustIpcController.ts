// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';

import {
  NetworkTrustChannels,
  type NetworkTrustAnswer,
  type NetworkTrustAnswerResult,
  type NetworkTrustDecision,
  type NetworkTrustNetwork,
  type NetworkTrustQuestion,
} from '../../../shared/macLinkNetworkTrust';
import type { NetworkTrustGate } from './NetworkTrustGate';
import type { NetworkTrustStore } from './NetworkTrustStore';

/** Secure renderer IPC for the trusted-network prompt (question push, answer invoke). */
export class NetworkTrustIpcController {
  private registered = false;
  private unsubscribeQuestion: (() => void) | null = null;
  private readonly loadingWindows = new Map<WebContents, () => void>();
  private readonly sentQuestionKeys = new Map<WebContents, string>();
  private readonly onBrowserWindowCreated = (_event: unknown, window: BrowserWindow): void => this.watchWindow(window);

  constructor(private readonly gate: NetworkTrustGate, private readonly store: NetworkTrustStore) {}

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
      const ok = answer ? await this.gate.answer(answer) : false;
      if (ok) this.sentQuestionKeys.clear();
      return { ok };
    });
    ipcMain.removeHandler(NetworkTrustChannels.networks);
    ipcMain.handle(NetworkTrustChannels.networks, async(event): Promise<NetworkTrustNetwork[]> => {
      this.requireTrusted(event);
      return (await this.store.list()).map(record => ({
        ...record,
        subnet: this.subnetFromKey(record.key),
      }));
    });
    ipcMain.removeHandler(NetworkTrustChannels.setDecision);
    ipcMain.handle(NetworkTrustChannels.setDecision, async(event, input: unknown): Promise<NetworkTrustAnswerResult> => {
      this.requireTrusted(event);
      const decision = this.parseDecision(input);
      if (!decision || decision.key.length > 256) return { ok: false };
      const record = await this.store.get(decision.key);
      if (!record && this.gate.currentQuestion()?.key !== decision.key) return { ok: false };
      await this.gate.setDecision(decision.key, decision.decision, record?.displayName ?? null);
      return { ok: true };
    });
    ipcMain.removeHandler(NetworkTrustChannels.forget);
    ipcMain.handle(NetworkTrustChannels.forget, async(event, input: unknown): Promise<NetworkTrustAnswerResult> => {
      this.requireTrusted(event);
      const key = input && typeof input === 'object' ? (input as Record<string, unknown>).key : undefined;
      if (typeof key !== 'string' || !key.trim() || key.length > 256) return { ok: false };
      if (!await this.store.get(key)) return { ok: false };
      await this.gate.forgetNetwork(key);
      return { ok: true };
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
    this.sentQuestionKeys.clear();
    ipcMain.removeHandler(NetworkTrustChannels.answer);
    ipcMain.removeHandler(NetworkTrustChannels.networks);
    ipcMain.removeHandler(NetworkTrustChannels.setDecision);
    ipcMain.removeHandler(NetworkTrustChannels.forget);
  }

  private parseAnswer(input: unknown): NetworkTrustAnswer | null {
    if (!input || typeof input !== 'object') return null;
    const answer = input as Record<string, unknown>;
    if (typeof answer.key !== 'string' || !answer.key.trim()) return null;
    if (answer.decision !== 'trusted' && answer.decision !== 'not-now' && answer.decision !== 'public') return null;
    return { key: answer.key, decision: answer.decision };
  }

  private parseDecision(input: unknown): { key: string; decision: NetworkTrustDecision } | null {
    if (!input || typeof input !== 'object') return null;
    const value = input as Record<string, unknown>;
    if (typeof value.key !== 'string' || !value.key.trim()) return null;
    if (value.decision !== 'trusted' && value.decision !== 'public') return null;
    return { key: value.key, decision: value.decision };
  }

  private subnetFromKey(key: string): string {
    const separator = key.indexOf('|');
    return separator >= 0 ? key.slice(separator + 1) : '';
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
    if (window.webContents.isLoading() || this.sentQuestionKeys.get(window.webContents) === question.key) return;
    if (this.gate.currentQuestion()?.key !== question.key) return;
    this.sentQuestionKeys.set(window.webContents, question.key);
    window.webContents.send(NetworkTrustChannels.question, { ...question });
  }

  private isApplicationUrl(url: string): boolean {
    return /^(file:|app:)/.test(url);
  }
}
