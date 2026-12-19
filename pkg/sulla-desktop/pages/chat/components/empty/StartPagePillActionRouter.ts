// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SullaFileBookmarkLink } from '@pkg/shared/sullaFileBookmark';
import type { WorkspaceTabRequest } from '@pkg/shared/workspaceTabRequest';

import { StartPagePillResolver, type StartPagePill } from './StartPagePillResolver';

export interface StartPagePillActionPorts {
  sendPrompt(prompt: string): void;
  openWorkspaceTab(request: WorkspaceTabRequest): Promise<void>;
  canOpenInEditor(path: string): boolean;
  openWithFilesHandler(fileId: string): Promise<unknown>;
  now?: () => number;
}

/**
 * Routes clicks on chat start-page pills: prompt pills send immediately in the
 * current chat, while file, URL, and artifact pills open in a full-width tab
 * without altering the current chat tab.
 */
export class StartPagePillActionRouter {
  constructor(private readonly ports: StartPagePillActionPorts) {}

  async handle(pill: StartPagePill): Promise<boolean> {
    switch (pill.kind) {
      case 'prompt':
        return this.handlePrompt(pill);
      case 'file':
        return this.handleFile(pill);
      case 'url':
        return this.handleUrl(pill);
      case 'artifact':
        return this.handleArtifact(pill);
      default:
        return false;
    }
  }

  private handlePrompt(pill: StartPagePill): boolean {
    const prompt = typeof pill.prompt === 'string' ? pill.prompt.trim() : '';
    if (!prompt) return false;

    this.ports.sendPrompt(prompt);

    return true;
  }

  private async handleFile(pill: StartPagePill): Promise<boolean> {
    if (!pill.url) return false;
    const parsed = SullaFileBookmarkLink.parse(pill.url);
    if (!parsed) return false;

    if (this.ports.canOpenInEditor(parsed.path)) {
      await this.ports.openWorkspaceTab({
        mode:         'paper',
        documentFile: {
          fileId:      parsed.fileId,
          path:        parsed.path,
          reloadNonce: this.now(),
        },
      });
    } else {
      await this.ports.openWithFilesHandler(parsed.fileId);
    }

    return true;
  }

  private async handleUrl(pill: StartPagePill): Promise<boolean> {
    if (!pill.url || !StartPagePillResolver.isAllowedWebUrl(pill.url)) return false;

    await this.ports.openWorkspaceTab({
      mode:  'browser',
      url:   pill.url,
      title: pill.title,
    });

    return true;
  }

  private async handleArtifact(pill: StartPagePill): Promise<boolean> {
    if (!pill.url) return false;
    const artifactId = StartPagePillResolver.extractArtifactId(pill.url);
    if (!artifactId) return false;

    await this.ports.openWorkspaceTab({
      mode:       'artifact',
      artifactId,
      title:      pill.title,
    });

    return true;
  }

  private now(): number {
    return this.ports.now ? this.ports.now() : Date.now();
  }
}
