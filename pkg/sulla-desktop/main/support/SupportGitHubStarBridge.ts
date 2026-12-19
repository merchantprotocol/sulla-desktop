// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { shell } from 'electron';

export type SupportGitHubStarFallbackReason =
  | 'github_not_connected'
  | 'github_token_missing_star_scope';

export interface SupportGitHubStarApiSuccessResult {
  starred:          true;
  method:           'github_api';
  repository:       string;
  url:              string;
  stargazersCount?: number;
}

export interface SupportGitHubStarBrowserFallbackResult {
  starred:        false;
  method:         'browser_fallback';
  fallbackOpened: boolean;
  repository:     string;
  url:            string;
  reason:         SupportGitHubStarFallbackReason;
  hint:           string;
}

export type SupportGitHubStarResult =
  | SupportGitHubStarApiSuccessResult
  | SupportGitHubStarBrowserFallbackResult;

export interface SupportGitHubStarProvider {
  starDefault(): Promise<SupportGitHubStarResult>;
}

/**
 * Standalone Support Center fallback when the main app's GitHub integration
 * bridge is not wired: opens the repository page externally via Electron shell.
 */
export class StandaloneSupportGitHubStarProvider implements SupportGitHubStarProvider {
  static readonly DEFAULT_REPOSITORY = 'merchantprotocol/sulla-desktop';
  static readonly DEFAULT_URL = 'https://github.com/merchantprotocol/sulla-desktop';
  static readonly FALLBACK_HINT = 'Connect GitHub in Integrations or click Star in the opened GitHub page.';

  private readonly openUrl: (url: string) => void | Promise<void>;

  constructor(openUrl?: (url: string) => void | Promise<void>) {
    this.openUrl = openUrl ?? ((url) => shell.openExternal(url));
  }

  async starDefault(): Promise<SupportGitHubStarResult> {
    const repository = StandaloneSupportGitHubStarProvider.DEFAULT_REPOSITORY;
    const url = StandaloneSupportGitHubStarProvider.DEFAULT_URL;
    let fallbackOpened = false;

    try {
      await this.openUrl(url);
      fallbackOpened = true;
    } catch {
      fallbackOpened = false;
    }

    return {
      starred:        false,
      method:         'browser_fallback',
      fallbackOpened,
      repository,
      url,
      reason:         'github_not_connected',
      hint:           StandaloneSupportGitHubStarProvider.FALLBACK_HINT,
    };
  }
}

/**
 * Decouples Support Center's GitHub star action from agent/vault GitHub tools.
 * In the full Desktop app, SupportMainAppWiring registers GitHubStarRepoService;
 * in standalone Support mode, calls fall back cleanly to StandaloneSupportGitHubStarProvider.
 */
export class SupportGitHubStarBridge implements SupportGitHubStarProvider {
  private providerFactory: (() => SupportGitHubStarProvider) | null = null;
  private readonly fallback: SupportGitHubStarProvider;

  constructor(fallback: SupportGitHubStarProvider = new StandaloneSupportGitHubStarProvider()) {
    this.fallback = fallback;
  }

  register(factory: () => SupportGitHubStarProvider): void {
    this.providerFactory = factory;
  }

  reset(): void {
    this.providerFactory = null;
  }

  starDefault(): Promise<SupportGitHubStarResult> {
    const provider = this.providerFactory ? this.providerFactory() : this.fallback;
    return provider.starDefault();
  }
}

export const supportGitHubStarBridge = new SupportGitHubStarBridge();
