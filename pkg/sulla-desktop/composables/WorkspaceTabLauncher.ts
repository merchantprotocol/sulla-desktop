// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { supportsDocumentEditor } from '@pkg/pages/files/editor/editorTypes';
import type { ChatArtifactRecord } from '@pkg/shared/chatArtifacts';
import {
  WorkspaceTabRequestValidator,
  type WorkspaceChatPromptMode,
  type WorkspaceDocumentFile,
  type WorkspaceTabRequest,
} from '@pkg/shared/workspaceTabRequest';

import type { BrowserTab, BrowserTabMode, FilesNavigationPayload } from './useBrowserTabs';

export interface WorkspaceTabCreateOptions {
  mode?:              BrowserTabMode;
  title?:             string;
  initialAgentId?:    string;
  initialPrompt?:     string;
  initialPromptMode?: WorkspaceChatPromptMode;
  filesNavigation?:   FilesNavigationPayload;
  documentFile?:      WorkspaceDocumentFile;
}

export interface WorkspaceTabArtifactLookupResult {
  threadId: string;
  artifact: ChatArtifactRecord;
  history:  unknown;
}

export interface WorkspaceTabLauncherPorts {
  getTabs(): readonly BrowserTab[];
  createTab(url: string, opts?: WorkspaceTabCreateOptions): BrowserTab;
  updateTab(id: string, updates: Partial<Omit<BrowserTab, 'id'>>): void;
  openDocumentTab(documentFile: WorkspaceDocumentFile, focus?: boolean): BrowserTab;
  focusTab(tabId: string): void;
  getArtifactById(artifactId: string): Promise<WorkspaceTabArtifactLookupResult | null>;
  supportsDocumentEditor?: (path: string) => boolean;
  now?: () => number;
}

/**
 * Validates and opens workspace tab requests in the shell renderer, with
 * browser rapid-click deduplication and in-flight artifact deduplication.
 */
export class WorkspaceTabLauncher {
  static readonly BROWSER_DEDUPE_WINDOW_MS = 1_500;

  private static shellInstance: WorkspaceTabLauncher | null = null;

  private readonly inFlightArtifacts = new Set<string>();
  private readonly recentBrowserOpens = new Map<string, { tabId: string; at: number }>();

  constructor(private readonly ports: WorkspaceTabLauncherPorts) {}

  /** Shared shell-renderer launcher so IPC events and local calls share dedupe state. */
  static shared(createPorts: () => WorkspaceTabLauncherPorts): WorkspaceTabLauncher {
    WorkspaceTabLauncher.shellInstance ??= new WorkspaceTabLauncher(createPorts());

    return WorkspaceTabLauncher.shellInstance;
  }

  static resetShared(): void {
    WorkspaceTabLauncher.shellInstance = null;
  }

  async open(rawRequest: unknown): Promise<BrowserTab | null> {
    const request = WorkspaceTabRequestValidator.validate(rawRequest);

    switch (request.mode) {
      case 'paper':
        return this.ports.openDocumentTab(request.documentFile, true);
      case 'files': {
        const tab = this.ports.createTab('about:blank', {
          mode:            'files',
          title:           request.title,
          filesNavigation: request.filesNavigation,
        });
        this.ports.focusTab(tab.id);

        return tab;
      }
      case 'browser':
        return this.openBrowserTab(request);
      case 'artifact':
        return this.openArtifactTab(request);
      case 'chat':
        return this.openChatTab(request);
    }
  }

  private openBrowserTab(request: Extract<WorkspaceTabRequest, { mode: 'browser' }>): BrowserTab {
    const now = this.now();
    const normalizedKey = this.browserUrlKey(request.url);
    const currentTabs = this.ports.getTabs();

    if (request.reuseExisting === true) {
      const existing = currentTabs.find(tab =>
        tab.mode === 'browser' && this.browserUrlKey(tab.url) === normalizedKey,
      );
      if (existing) {
        this.ports.focusTab(existing.id);

        return existing;
      }
    }

    this.pruneRecentBrowserOpens(now);
    const recent = this.recentBrowserOpens.get(normalizedKey);
    if (recent && now - recent.at < WorkspaceTabLauncher.BROWSER_DEDUPE_WINDOW_MS) {
      const existing = currentTabs.find(tab => tab.id === recent.tabId && tab.mode === 'browser');
      if (existing) {
        this.ports.focusTab(existing.id);

        return existing;
      }
    }

    const tab = this.ports.createTab(request.url, {
      mode: 'browser',
      ...(request.title ? { title: request.title } : {}),
    });
    this.recentBrowserOpens.set(normalizedKey, { tabId: tab.id, at: now });
    this.ports.focusTab(tab.id);

    return tab;
  }

  private async openArtifactTab(request: Extract<WorkspaceTabRequest, { mode: 'artifact' }>): Promise<BrowserTab | null> {
    const artifactUrl = `sulla-artifact://${ encodeURIComponent(request.artifactId) }`;
    const existingDocument = this.ports.getTabs().find(tab => tab.mode === 'document' && tab.url === artifactUrl);
    if (existingDocument) {
      this.ports.focusTab(existingDocument.id);

      return existingDocument;
    }

    if (this.inFlightArtifacts.has(request.artifactId)) return null;
    this.inFlightArtifacts.add(request.artifactId);

    try {
      const result = await this.ports.getArtifactById(request.artifactId);
      if (!result?.artifact) return null;

      const { artifact } = result;
      const editorSupported = this.ports.supportsDocumentEditor ?? supportsDocumentEditor;
      if (artifact.filesRegistrationStatus === 'synced'
        && typeof artifact.filesFileId === 'string' && artifact.filesFileId
        && typeof artifact.filesPath === 'string' && artifact.filesPath
        && editorSupported(artifact.filesPath)) {
        return this.ports.openDocumentTab({
          fileId: artifact.filesFileId,
          path:   artifact.filesPath,
          ...(typeof artifact.filesCollectionId === 'string' && artifact.filesCollectionId
            ? { collectionId: artifact.filesCollectionId }
            : {}),
        }, true);
      }

      const alreadyOpened = this.ports.getTabs().find(tab => tab.mode === 'document' && tab.url === artifactUrl);
      if (alreadyOpened) {
        this.ports.focusTab(alreadyOpened.id);

        return alreadyOpened;
      }

      const tab = this.ports.createTab(artifactUrl, {
        mode:  'document',
        title: request.title || artifact.name || 'Document',
      });
      this.ports.updateTab(tab.id, { content: this.renderFallbackArtifactContent(artifact) });
      this.ports.focusTab(tab.id);

      return tab;
    } finally {
      this.inFlightArtifacts.delete(request.artifactId);
    }
  }

  private openChatTab(request: Extract<WorkspaceTabRequest, { mode: 'chat' }>): BrowserTab {
    const tab = this.ports.createTab('about:blank', {
      mode: 'chat',
      ...(request.title ? { title: request.title } : {}),
      ...(request.initialAgentId ? { initialAgentId: request.initialAgentId } : {}),
      ...(request.initialPrompt ? { initialPrompt: request.initialPrompt } : {}),
      ...(request.initialPromptMode ? { initialPromptMode: request.initialPromptMode } : {}),
    });
    this.ports.focusTab(tab.id);

    return tab;
  }

  private browserUrlKey(url: string): string {
    try {
      const parsed = new URL(url);
      parsed.hash = '';

      return parsed.toString().replace(/\/$/, '');
    } catch {
      return url.trim().replace(/\/$/, '');
    }
  }

  private pruneRecentBrowserOpens(now: number): void {
    for (const [key, entry] of this.recentBrowserOpens) {
      if (now - entry.at >= WorkspaceTabLauncher.BROWSER_DEDUPE_WINDOW_MS) {
        this.recentBrowserOpens.delete(key);
      }
    }
  }

  private renderFallbackArtifactContent(artifact: ChatArtifactRecord): string {
    if (artifact.kind === 'html') return artifact.content;
    const language = artifact.kind === 'code' && artifact.language ? ` · ${ this.escapeHtml(artifact.language) }` : '';

    return `<main style="max-width:960px;margin:0 auto;padding:32px;color:var(--text-primary);font:14px/1.6 var(--font-mono)"><h1 style="font:600 22px/1.3 var(--font-body)">${ this.escapeHtml(artifact.name) }</h1><p style="color:var(--text-muted)">${ this.escapeHtml(artifact.kind) }${ language }</p><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${ this.escapeHtml(artifact.content) }</pre></main>`;
  }

  private escapeHtml(value: string): string {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private now(): number {
    return this.ports.now ? this.ports.now() : Date.now();
  }
}
