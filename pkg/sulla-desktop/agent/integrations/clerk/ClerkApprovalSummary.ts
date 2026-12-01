// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ClerkError } from './ClerkError';

import type { ClerkEnvironment } from './ClerkEndpoints';
import type { ClerkCaller } from './ClerkClient';
import type { VaultApprovalRequiredError } from '../../../vault-broker';
import type { ToolExecutionContext } from '../../tools/executionContext';

interface ClerkVaultApprovalContext extends NonNullable<VaultApprovalRequiredError['approvalContext']> {
  requesterAgentId: string;
  jobId: string | null;
  threadId: string | null;
  action: string;
  changes: Record<string, string>;
}

/** Verifies a vault approval context field by field and renders the escaped owner-tap card title. */
export class ClerkApprovalSummary {
  private readonly safeSummaryFieldNames = new Set([
    'email', 'email_address', 'first_name', 'last_name', 'name', 'username', 'role', 'slug', 'identifier', 'status',
    'banned', 'locked', 'suspended', 'reset_client_trust', 'public', 'created_at', 'updated_at', 'deleted_at',
    'limit', 'offset', 'order_by', 'starting_after', 'ending_before', 'count',
  ]);

  /** Verify the vault-issued approval context against this request and render the exact owner-tap title. */
  verifiedTitle(
    input: VaultApprovalRequiredError['approvalContext'],
    selected: ClerkEnvironment,
    method: string,
    path: string,
    action: string,
    requester: ToolExecutionContext,
    binding: ClerkCaller['binding'],
  ): string {
    const details = input as (NonNullable<VaultApprovalRequiredError['approvalContext']> & Partial<ClerkVaultApprovalContext>) | undefined;
    if (!details || details.selectedEnvironment !== selected ||
        !['staging', 'production'].includes(details.effectiveEnvironment) ||
        !/^ins_[A-Za-z0-9]+$/.test(details.instanceId) || details.method !== method ||
        details.path !== path || !/^\/v1(?:\/[A-Za-z0-9._~-]+)+$/.test(details.path) ||
        typeof details.query !== 'string' || details.query.length > 4_000 ||
        details.action !== action || details.requesterAgentId !== requester.agent_id ||
        details.jobId !== (requester.job_id ?? null) || details.threadId !== (requester.thread_id ?? null) ||
        !details.changes || typeof details.changes !== 'object' || Array.isArray(details.changes)) {
      throw new ClerkError(403, 'Clerk could not verify the approval target. Nothing was sent.');
    }
    const options: Record<string, string | boolean> = {};
    for (const [key, value] of Object.entries(details.options ?? {})) {
      if (key === 'reset_client_trust' && typeof value === 'boolean') options[key] = value;
      else if (key === 'requesting_user_id' && typeof value === 'string' && /^user_[A-Za-z0-9]{1,200}$/.test(value)) options[key] = value;
      else throw new ClerkError(403, 'Clerk approval options could not be verified. Nothing was sent.');
    }
    const entries = Object.entries(details.changes);
    for (const [key, value] of entries) {
      if (!this.safeSummaryPath(key) || typeof value !== 'string' || !this.safeSummaryValue(key, value)) {
        throw new ClerkError(403, 'Clerk approval summary could not be verified. Nothing was sent.');
      }
    }
    if (entries.length > 40 || entries.reduce((size, [key, value]) => size + key.length + value.length + 2, details.query.length) > 4_000 ||
        !this.safeSummaryQuery(method, details.query)) {
      throw new ClerkError(403, 'Clerk approval summary could not be verified. Nothing was sent.');
    }
    // resolveBearer issues this pod identity and a session binding from trusted host-local state.
    const mainChat = !!binding && requester.pod_id === 'desktop-main' && !requester.job_id && !requester.workflow_execution_id;
    return this.approvalTitle({ ...details, options, changes: Object.fromEntries(entries) }, Object.keys(details.changes), mainChat);
  }

  private safeSummaryText(value: string): boolean {
    if (value.length > 4_000 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ||
        /(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9+/_=-]+|Bearer\s+\S+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/i.test(value)) return false;
    return true;
  }

  private escapeDisplayText(value: string): string {
    const redacted = value
      .replace(/(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9+/_=-]+/gi, '[REDACTED]')
      .replace(/Bearer\s+\S+/gi, '[REDACTED]')
      .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
      .replace(/[A-Fa-f0-9]{32,}/g, '[REDACTED]')
      .replace(/[A-Za-z0-9+/]{40,}={0,2}/g, '[REDACTED]');
    const separators = new Set([0x2e, 0x5b, 0x5d, 0x22, 0x5c, 0x2c, 0x3a, 0x3b, 0x3d, 0x26, 0x3f, 0x7c]);
    return [...redacted].map(character => {
      const code = character.codePointAt(0) ?? 0;
      const control = code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
      return control || /\p{Cf}/u.test(character) || separators.has(code) ? `\\u{${ code.toString(16) }}` : character;
    }).join('');
  }

  private safeSummaryQuery(method: string, query: string): boolean {
    if (!this.safeSummaryText(query)) return false;
    if (!query) return true;
    if (method !== 'GET' || !query.startsWith('?')) return false;
    const pairs = query.slice(1).split('&');
    return pairs.every(pair => {
      const separator = pair.indexOf('=');
      if (separator < 1 || pair.slice(separator + 1).includes('=')) return false;
      const key = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (!['limit', 'offset', 'order_by', 'starting_after', 'ending_before', 'count', 'user_id', 'client_id', 'status', 'query', 'paginated'].includes(key)) return false;
      return this.safeSummaryValue(key, value);
    });
  }

  private safeSummaryPath(path: string): boolean {
    if (!path || !this.safeSummaryText(path) || /[,:;=&?|]/.test(path)) return false;
    // Paths are dot-separated property names, array indices, or bracket-quoted keys.
    return path === '$' || /^\$(?:\[\d+\])*$/.test(path) ||
      /^(?:[A-Za-z_$][A-Za-z0-9_$-]*|\["(?:[^"\\]|\\.)*"\])(?:\[\d+\])*(?:(?:\.(?:[A-Za-z_$][A-Za-z0-9_$-]*|\["(?:[^"\\]|\\.)*"\])|\["(?:[^"\\]|\\.)*"\]|\[\d+\])(?:\[\d+\])*)*$/.test(path);
  }

  private safeSummaryValue(path: string, value: string): boolean {
    const normalizedPath = path.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
    const compactPath = normalizedPath.replace(/[^a-z0-9]/g, '');
    const sensitive = normalizedPath.split(/[^a-z0-9]+/).some(part => [
      'pass', 'password', 'secret', 'token', 'jwt', 'credential', 'credentials', 'digest',
    ].includes(part)) || [
      'privatekey', 'clientsecret', 'apikey', 'verificationcode', 'resetcode', 'signincode', 'actorcode', 'authorizationcode',
    ].some(part => compactPath.includes(part));
    if (sensitive) return value === '"[redacted]"';
    const fieldPath = path.replace(/(?:\[\d+\])+$/, '');
    const field = /(?:^|\.)([A-Za-z_$][A-Za-z0-9_$-]*)$/.exec(fieldPath)?.[1]?.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
    const metadata = /(?:^|\.)(?:[A-Za-z_$][A-Za-z0-9_$-]*_metadata)(?:\.|\[|$)/i.test(path);
    const safeField = field !== undefined && this.safeSummaryFieldNames.has(field);
    if (value === 'null') return safeField && !metadata;
    if (value === 'true' || value === 'false') return safeField && !metadata;
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      const preview = value.slice(1, -1);
      if (/[",:;=&?|]/.test(preview) || !this.safeSummaryText(preview)) return false;
      if (/^\[(?:redacted|set|empty object|empty array|number|boolean|null)\]$/.test(preview)) return true;
      return safeField && !metadata && [...preview].length <= 80;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(value) as unknown } catch { return false }
    return typeof parsed === 'number' && value === JSON.stringify(parsed);
  }

  private approvalTitle(context: ClerkVaultApprovalContext, vaultPaths: string[], mainChat: boolean): string {
    const options = Object.entries(context.options).map(([key, value]) => `${ key }=${ value }`).join(', ');
    const entries = Object.entries(context.changes);
    const renderedPaths = new Set(entries.map(([path]) => path));
    if (renderedPaths.size !== vaultPaths.length || vaultPaths.some(path => !renderedPaths.has(path))) {
      throw new ClerkError(403, 'Clerk could not show every changed field on the approval card. Nothing was sent.');
    }
    const changes = entries.map(([key, value]) => `${ key }: ${ value }`).join(', ');
    const optionsSummary = options ? `; options ${ options }` : '';
    const changesSummary = changes ? `; changes ${ changes }` : '';
    const display = (value: string) => this.escapeDisplayText(value);
    const job = context.jobId ? `job ${ display(context.jobId) }` : mainChat ? 'main chat' : 'unknown job';
    const title = `Allow Clerk ${ context.selectedEnvironment } change (effective ${ context.effectiveEnvironment }, instance ${ context.instanceId }) requested by agent ${ display(context.requesterAgentId) } (${ job }, thread ${ display(context.threadId ?? 'unknown') }): ${ context.action }; ${ context.method } ${ context.path }${ context.query }${ optionsSummary }${ changesSummary }?`;
    if (title.length > 4_000) throw new ClerkError(403, 'Clerk changes are too large to show on an approval card; split the change. Nothing was sent.');
    return title;
  }
}
