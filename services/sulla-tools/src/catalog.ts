// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';

import {
  githubRepositoryFromArgs,
  scopeToolExecutionContext as scopeCredentialExecutionContext,
  scopeToolExecutionContextToAccount,
} from '../../../pkg/sulla-desktop/agent/tools/credentialScope.js';
import type { ToolExecutionContext } from '../../../packages/runtime-protocol/src/executionContext.js';
import type { ToolExecutionTarget } from '../../../packages/runtime-protocol/src/executionTargets.js';

export interface CatalogTool {
  name:            string;
  category:        string;
  description:     string;
  schemaDef:       Record<string, unknown>;
  executionTarget: ToolExecutionTarget;
  operationTypes:  string[];
  deadlineMs?:     number;
}

let registry: typeof import('../../../pkg/sulla-desktop/agent/tools/registry.js').toolRegistry;
const tools = new Map<string, CatalogTool>();

export async function initializeCatalog(): Promise<void> {
  await import('../../../pkg/sulla-desktop/agent/tools/manifests.js');
  ({ toolRegistry: registry } = await import('../../../pkg/sulla-desktop/agent/tools/registry.js'));
  for (const { category } of registry.getCategoriesWithDescriptions()) {
    for (const name of registry.getToolNamesForCategory(category)) {
      tools.set(name, {
        name,
        category,
        description:     registry.getToolDescription(name),
        schemaDef:       registry.getSchemaDef(name) ?? {},
        executionTarget: registry.getExecutionTarget(name) ?? 'desktop-local',
        operationTypes:  registry.getOperationTypes(name),
        deadlineMs:      registry.getDeadlineMs(name),
      });
    }
  }
}

export function resolveTool(category: string, requested: string): CatalogTool | undefined {
  const tool = tools.get(`${ category }_${ requested }`) ?? tools.get(requested);

  return tool?.category === category ? tool : undefined;
}

export function listTools(category?: string): CatalogTool[] {
  return [...tools.values()].filter(tool => !category || tool.category === category).sort((a, b) => a.name.localeCompare(b.name));
}

const FIXED_INTEGRATION_CATEGORIES: Readonly<Record<string, string>> = {
  github:  'github',
  slack:   'slack',
  discord: 'discord',
  gdrive:  'google_drive',
  mobile:  'sulla-cloud',
};
const execFile = promisify(execFileCallback);

function repositoryFromGitHubRemote(remote: string): string | undefined {
  const ssh = /^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(remote);
  if (ssh) return ssh[1];
  try {
    const url = new URL(remote);
    const repository = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
    return url.protocol === 'https:' && url.hostname === 'github.com' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
      ? repository
      : undefined;
  } catch {
    return undefined;
  }
}

async function githubGitRepository(tool: CatalogTool, args: unknown): Promise<string | undefined> {
  if (!['git_fetch', 'git_pull', 'git_push'].includes(tool.name) || !args || typeof args !== 'object') return undefined;
  // Agent-local paths only exist in the worker container. The canonical Git
  // worker resolves its configured remote there, then the Desktop broker
  // derives and enforces the repository scope from that authoritative URL.
  if (tool.executionTarget === 'agent-local') return undefined;
  const values = args as Record<string, unknown>;
  const absolutePath = typeof values.absolutePath === 'string' ? values.absolutePath.trim() : '';
  const remote = typeof values.remote === 'string' && values.remote.trim() ? values.remote.trim() : 'origin';
  if (!absolutePath) return undefined;
  const result = await execFile('git', ['-C', absolutePath, 'remote', 'get-url', remote], { timeout: 10_000 });
  return repositoryFromGitHubRemote(result.stdout.trim());
}

function notifyUsesMobileDelivery(tool: CatalogTool, args: unknown): boolean {
  if (tool.name !== 'notify_user' || !args || typeof args !== 'object') return false;
  const targets = (args as Record<string, unknown>).targets;
  if (typeof targets === 'string') return targets.trim().toLowerCase() === 'mobile';
  return Array.isArray(targets) && targets.some(target =>
    typeof target === 'string' && target.trim().toLowerCase() === 'mobile');
}

class BirchCatalogCredentialScoper {
  private static readonly INTEGRATION_ID = 'birch';
  private static readonly METADATA_ONLY_TOOLS = new Set(['birch_list_accounts', 'list_accounts']);

  isMetadataOnly(toolName: string): boolean {
    return BirchCatalogCredentialScoper.METADATA_ONLY_TOOLS.has(toolName);
  }

  async scope(ctx: ToolExecutionContext, args: unknown): Promise<ToolExecutionContext> {
    const explicitAccountId = this.extractExplicitAccountId(args);
    if (explicitAccountId === 'invalid') {
      return ctx;
    }

    try {
      if (explicitAccountId !== undefined) {
        return await scopeToolExecutionContextToAccount(
          ctx,
          BirchCatalogCredentialScoper.INTEGRATION_ID,
          explicitAccountId,
        );
      }
      return await scopeCredentialExecutionContext(ctx, BirchCatalogCredentialScoper.INTEGRATION_ID, undefined, { strict: true });
    } catch (error) {
      if (this.isScopeMismatchError(error)) {
        throw error;
      }
      return ctx;
    }
  }

  private extractExplicitAccountId(args: unknown): string | undefined | 'invalid' {
    if (!args || typeof args !== 'object' || Array.isArray(args) || !('account_id' in args)) {
      return undefined;
    }
    const value = (args as Record<string, unknown>).account_id;
    if (value === undefined || value === null) {
      return undefined;
    }
    if (typeof value !== 'string') {
      return 'invalid';
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : 'invalid';
  }

  private isScopeMismatchError(error: unknown): boolean {
    return error instanceof Error && /Verified credential scope does not match/i.test(error.message);
  }
}

/** Credential authority is derived from the trusted catalog entry, never caller-selected. */
export function credentialIntegrationForTool(tool: CatalogTool, args: unknown): string | undefined {
  if (tool.category === 'birch') {
    return new BirchCatalogCredentialScoper().isMetadataOnly(tool.name) ? undefined : 'birch';
  }
  return FIXED_INTEGRATION_CATEGORIES[tool.category] ??
    (tool.name === 'reconcile_github_pr_mirror' ? 'github' : undefined) ??
    (notifyUsesMobileDelivery(tool, args) ? 'sulla-cloud' : undefined);
}

/**
 * Narrow verified tool authority to the credential selected by the trusted
 * runtime. Tool arguments can select a repository or Birch account_id, and
 * scope mismatches always fail closed.
 */
export async function scopeToolExecutionContext(
  ctx: ToolExecutionContext,
  tool: CatalogTool,
  args: unknown,
): Promise<ToolExecutionContext> {
  const integrationId = credentialIntegrationForTool(tool, args);
  if (!integrationId) return ctx;
  if (integrationId === 'birch') {
    return new BirchCatalogCredentialScoper().scope(ctx, args);
  }
  const repository = integrationId === 'github'
    ? githubRepositoryFromArgs(args) ?? await githubGitRepository(tool, args)
    : undefined;
  return scopeCredentialExecutionContext(ctx, integrationId, repository);
}

export async function executeCatalogTool(ctx: ToolExecutionContext, tool: CatalogTool, args: unknown): Promise<unknown> {
  const worker = await registry.createTool(tool.name);
  worker.executionContext = ctx;
  return worker.call(args);
}
