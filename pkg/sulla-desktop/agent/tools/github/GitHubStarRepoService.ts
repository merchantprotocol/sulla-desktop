// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createGitHubOctokit } from './octokit';

import type { ToolExecutionContext } from '../executionContext';

export interface GitHubStarRepoInput {
  owner?:        string;
  repo?:         string;
  openFallback?: boolean;
}

export type GitHubStarFallbackReason =
  | 'github_not_connected'
  | 'github_token_missing_star_scope';

export interface GitHubStarApiSuccessResult {
  starred:          true;
  method:           'github_api';
  repository:       string;
  url:              string;
  stargazersCount?: number;
}

export interface GitHubStarBrowserFallbackResult {
  starred:        false;
  method:         'browser_fallback';
  fallbackOpened: boolean;
  repository:     string;
  url:            string;
  reason:         GitHubStarFallbackReason;
  hint:           string;
}

export type GitHubStarRepoResult =
  | GitHubStarApiSuccessResult
  | GitHubStarBrowserFallbackResult;

export interface GitHubStarOctokitLike {
  activity: {
    starRepoForAuthenticatedUser(params: { owner: string; repo: string }): Promise<unknown>;
  };
  repos?: {
    get(params: { owner: string; repo: string }): Promise<{ data?: { stargazers_count?: number } }>;
  };
}

export interface GitHubStarRepoServiceDependencies {
  createOctokit?: (executionContext?: ToolExecutionContext) => Promise<GitHubStarOctokitLike>;
  openUrl?:       (url: string) => void | Promise<void>;
}

/**
 * Stars a GitHub repository (defaulting to merchantprotocol/sulla-desktop) via the
 * connected GitHub integration, falling back cleanly to opening the repository URL
 * when GitHub is not connected or the stored token lacks starring permission.
 */
export class GitHubStarRepoService {
  static readonly DEFAULT_OWNER = 'merchantprotocol';
  static readonly DEFAULT_REPO = 'sulla-desktop';
  static readonly DEFAULT_REPOSITORY = 'merchantprotocol/sulla-desktop';
  static readonly FALLBACK_HINT = 'Connect GitHub in Integrations or click Star in the opened GitHub page.';
  static readonly MISSING_ACCOUNT_ERROR_MESSAGE = 'No local vault account is configured for github';

  private static readonly SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/;
  private static readonly SCOPE_MISMATCH_PATTERNS: readonly RegExp[] = [
    /verified credential scope does not match/i,
    /signed credential scope/i,
    /requires a verified tool execution context/i,
  ];
  private static readonly MISSING_CONNECTION_PATTERNS: readonly RegExp[] = [
    /no local vault account is configured for github/i,
    /github is not connected/i,
    /\bno github (?:account|token|credentials?)\b/i,
    /\bmissing github (?:account|token|credentials?)\b/i,
    /github (?:account|token|credentials?) (?:is )?(?:not configured|not connected|missing|not found)/i,
  ];

  private readonly createOctokit: (executionContext?: ToolExecutionContext) => Promise<GitHubStarOctokitLike>;
  private readonly openUrl: (url: string) => void | Promise<void>;

  constructor(deps: GitHubStarRepoServiceDependencies = {}) {
    this.createOctokit = deps.createOctokit ?? ((ctx) => createGitHubOctokit(ctx));
    this.openUrl = deps.openUrl ?? ((url) => this.openUrlInAppSafely(url));
  }

  /** Resolve owner/repo scope from tool arguments, defaulting omitted parts to merchantprotocol/sulla-desktop. */
  static repositoryFromArgs(args: unknown): string {
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      const values = args as Record<string, unknown>;
      const explicit = typeof values.repository === 'string' ? values.repository.trim().replace(/^\/+|\/+$/g, '') : '';
      if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(explicit)) {
        return explicit;
      }
      const owner = typeof values.owner === 'string' && values.owner.trim()
        ? values.owner.trim()
        : GitHubStarRepoService.DEFAULT_OWNER;
      const repo = typeof values.repo === 'string' && values.repo.trim()
        ? values.repo.trim()
        : GitHubStarRepoService.DEFAULT_REPO;
      return `${ owner }/${ repo }`;
    }
    return GitHubStarRepoService.DEFAULT_REPOSITORY;
  }

  /** True only for the exact missing local GitHub vault account error from IntegrationService. */
  static isMissingAccountError(error: unknown): boolean {
    return error instanceof Error && error.message === GitHubStarRepoService.MISSING_ACCOUNT_ERROR_MESSAGE;
  }

  /** True when the verified context already carries a credential scope incompatible with starring targetRepository. */
  static hasConflictingCredentialScope(ctx: ToolExecutionContext, targetRepository: string): boolean {
    const existing = ctx.credential_scope;
    if (!existing) return false;
    if (existing.item_id !== undefined) return true;
    if (existing.integration_id !== undefined && existing.integration_id !== 'github') return true;
    if (existing.account_id !== undefined) return true;
    if (existing.repository !== undefined && existing.repository !== targetRepository) return true;
    return false;
  }

  async starDefault(executionContext?: ToolExecutionContext): Promise<GitHubStarRepoResult> {
    return this.starRepo({}, executionContext);
  }

  async starRepo(
    input: GitHubStarRepoInput = {},
    executionContext?: ToolExecutionContext,
  ): Promise<GitHubStarRepoResult> {
    const owner = this.resolveSegment(input.owner, GitHubStarRepoService.DEFAULT_OWNER, 'owner');
    const repo = this.resolveSegment(input.repo, GitHubStarRepoService.DEFAULT_REPO, 'repo');
    const openFallback = input.openFallback !== false;

    const repository = `${ owner }/${ repo }`;
    const url = `https://github.com/${ owner }/${ repo }`;

    let octokit: GitHubStarOctokitLike;
    try {
      octokit = await this.createOctokit(executionContext);
    } catch (error) {
      const reason = this.classifyCreateOctokitError(error);
      if (reason) {
        return this.buildBrowserFallback(repository, url, reason, openFallback);
      }
      throw error;
    }

    try {
      await octokit.activity.starRepoForAuthenticatedUser({ owner, repo });
    } catch (error) {
      const reason = this.classifyStarApiError(error);
      if (reason) {
        return this.buildBrowserFallback(repository, url, reason, openFallback);
      }
      throw error;
    }

    const stargazersCount = await this.fetchStargazersCount(octokit, owner, repo);
    return {
      starred:         true,
      method:          'github_api',
      repository,
      url,
      stargazersCount,
    };
  }

  private resolveSegment(raw: string | undefined, fallback: string, label: 'owner' | 'repo'): string {
    if (raw === undefined) {
      return fallback;
    }
    if (typeof raw !== 'string') {
      throw new Error(`Invalid GitHub ${ label }: expected a string`);
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || !GitHubStarRepoService.SEGMENT_PATTERN.test(trimmed)) {
      throw new Error(`Invalid GitHub ${ label }: "${ raw }" must match /^[A-Za-z0-9_.-]+$/`);
    }
    return trimmed;
  }

  private async fetchStargazersCount(
    octokit: GitHubStarOctokitLike,
    owner: string,
    repo: string,
  ): Promise<number | undefined> {
    if (!octokit.repos?.get) {
      return undefined;
    }
    try {
      const response = await octokit.repos.get({ owner, repo });
      const count = response?.data?.stargazers_count;
      return typeof count === 'number' ? count : undefined;
    } catch {
      return undefined;
    }
  }

  private classifyCreateOctokitError(error: unknown): GitHubStarFallbackReason | null {
    if (this.isScopeMismatchError(error)) {
      return null;
    }
    if (this.isMissingConnectionError(error)) {
      return 'github_not_connected';
    }
    return null;
  }

  private classifyStarApiError(error: unknown): GitHubStarFallbackReason | null {
    if (this.isScopeMismatchError(error)) {
      return null;
    }
    const status = this.extractHttpStatus(error);
    if (status === 403 || status === 404) {
      return 'github_token_missing_star_scope';
    }
    if (this.isMissingConnectionError(error)) {
      return 'github_not_connected';
    }
    return null;
  }

  private isScopeMismatchError(error: unknown): boolean {
    const message = this.extractErrorMessage(error);
    return GitHubStarRepoService.SCOPE_MISMATCH_PATTERNS.some((pattern) => pattern.test(message));
  }

  private isMissingConnectionError(error: unknown): boolean {
    const message = this.extractErrorMessage(error);
    return GitHubStarRepoService.MISSING_CONNECTION_PATTERNS.some((pattern) => pattern.test(message));
  }

  private extractErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }
    if (error && typeof error === 'object' && 'message' in error) {
      return String((error as { message?: unknown }).message ?? '');
    }
    return String(error ?? '');
  }

  private extractHttpStatus(error: unknown): number | undefined {
    if (!error || typeof error !== 'object') {
      return undefined;
    }
    const candidate = error as {
      status?:     unknown;
      statusCode?: unknown;
      response?:   { status?: unknown };
    };
    const raw = candidate.status ?? candidate.statusCode ?? candidate.response?.status;
    return typeof raw === 'number' ? raw : undefined;
  }

  private async buildBrowserFallback(
    repository: string,
    url: string,
    reason: GitHubStarFallbackReason,
    openFallback: boolean,
  ): Promise<GitHubStarBrowserFallbackResult> {
    let fallbackOpened = false;
    if (openFallback) {
      try {
        await this.openUrl(url);
        fallbackOpened = true;
      } catch {
        fallbackOpened = false;
      }
    }
    return {
      starred:        false,
      method:         'browser_fallback',
      fallbackOpened,
      repository,
      url,
      reason,
      hint:           GitHubStarRepoService.FALLBACK_HINT,
    };
  }

  private async openUrlInAppSafely(url: string): Promise<void> {
    const windowModule = await import('../../../window');
    if (typeof windowModule.openUrlInApp !== 'function') {
      throw new Error('openUrlInApp is not available in this runtime');
    }
    windowModule.openUrlInApp(url);
  }
}
