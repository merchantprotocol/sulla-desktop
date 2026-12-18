// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionPayload } from '@pkg/shared/decisions';
import {
  toolDecisionPort,
  type ToolDecisionHandle,
  type ToolDecisionPort,
  type ToolDecisionRequest,
} from '../tools/toolDecisionPort';
import {
  configuredVaultBrokerProvider,
  VaultApprovalRequiredError,
  VaultBrokerError,
  type BrokerExecuteResponse,
  type LocalVaultApprovalClient,
  type VaultApprovalContext,
} from '../../vault-broker';
import type {
  VaultAskFirstExecutionOptions,
  VaultAskFirstExecutor,
} from './VaultAskFirstApprovalTypes';

const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60_000;
const MAX_TITLE_LENGTH = 140;
const MAX_DETAIL_ENTRIES = 8;
const MAX_DETAIL_VALUE_LENGTH = 80;
const SECRET_KEY_PATTERN = /(?:token|password|passwd|secret|api_?key|private_?key|authorization|cookie|credential|x-api-key)/i;
const TWILIO_API_KEY_SID_PATTERN = /\bSK[0-9a-fA-F]{32}\b/g;
const AUTH_HEADER_PATTERN = /\bauthorization\s*([:=])\s*(?:(?:Basic|Bearer|Token|Bot)\s+)?[^\s&;,]+/gi;
const BASIC_AUTH_PATTERN = /\bBasic\s+[^\s&;,]+/gi;
const BEARER_AUTH_PATTERN = /\bBearer\s+[^\s&;,]+/gi;
const KEY_VALUE_SECRET_PATTERN = /\b([a-z0-9_.-]*(?:token|password|passwd|secret|api_?key|private_?key|credential|auth_?key|x-api-key))\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s&;,]+)/gi;
const KNOWN_SECRET_PREFIX_PATTERN = /\b(?:sk_(?:live|test)_[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g;
const WHITESPACE_CONTROL_PATTERN = /[\r\n\t]+/g;
const OTHER_CONTROL_PATTERN = /[\u0000-\u001F\u007F]/g;

export type VaultApprovalClientPort = Pick<LocalVaultApprovalClient, 'approve'>;

export interface VaultAskFirstApprovalBridgePorts {
  readonly decisionPort?: () => ToolDecisionPort;
  readonly approvalClient?: () => VaultApprovalClientPort | null;
  readonly defaultTimeoutMs?: number;
}

interface ResolvedApprovalSummary {
  readonly integrationId?: string;
  readonly accountId?: string;
  readonly itemId?: string;
  readonly itemName?: string;
  readonly requesterAgentId: string;
  readonly action?: string;
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly summary?: string;
  readonly details: ReadonlyArray<readonly [string, string]>;
}

/**
 * Reusable Desktop bridge for Vault `askFirst: true` (HTTP 428 `approval_required`).
 *
 * Opens a single Decide approval via Desktop's DecisionService (which renders in both
 * the active chat thread and the Decide page), pauses HumanWaitAwareDeadline while waiting,
 * mints the one-time Vault approvalId on Approve, retries once, and fails closed on Deny,
 * Expire, Cancel, or missing runtime/thread context.
 */
export class VaultAskFirstApprovalBridge implements VaultAskFirstExecutor {
  private readonly decisionPortProvider: () => ToolDecisionPort;
  private readonly approvalClientProvider: () => VaultApprovalClientPort | null;
  private readonly defaultTimeoutMs: number;
  private readonly inFlightApprovals = new Map<string, Promise<BrokerExecuteResponse>>();

  constructor(ports: VaultAskFirstApprovalBridgePorts = {}) {
    this.decisionPortProvider = ports.decisionPort ?? (() => toolDecisionPort.resolve());
    this.approvalClientProvider = ports.approvalClient ?? (() => configuredVaultBrokerProvider.getConfiguredApprovalClient());
    this.defaultTimeoutMs = typeof ports.defaultTimeoutMs === 'number' && Number.isFinite(ports.defaultTimeoutMs) && ports.defaultTimeoutMs > 0
      ? ports.defaultTimeoutMs
      : DEFAULT_APPROVAL_TIMEOUT_MS;
  }

  static createDesktop(): VaultAskFirstApprovalBridge {
    return new VaultAskFirstApprovalBridge();
  }

  async executeWithApproval(options: VaultAskFirstExecutionOptions): Promise<BrokerExecuteResponse> {
    try {
      return await options.execute(undefined);
    } catch (error) {
      if (!(error instanceof VaultApprovalRequiredError)) {
        throw error;
      }
      const operationId = typeof error.operationId === 'string' ? error.operationId.trim() : '';
      if (!operationId) {
        throw new VaultBrokerError(
          'approval_unavailable',
          'Vault approval response did not include an operation id. Nothing was sent.',
          403,
        );
      }
      const existing = this.inFlightApprovals.get(operationId);
      if (existing) {
        return options.humanWaitScope
          ? options.humanWaitScope.whileWaitingOnHuman(existing)
          : existing;
      }
      const approvalFlow = this.handleApprovalRequired(operationId, error, options);
      this.inFlightApprovals.set(operationId, approvalFlow);
      try {
        return await approvalFlow;
      } finally {
        if (this.inFlightApprovals.get(operationId) === approvalFlow) {
          this.inFlightApprovals.delete(operationId);
        }
      }
    }
  }

  private async handleApprovalRequired(
    operationId: string,
    error: VaultApprovalRequiredError,
    options: VaultAskFirstExecutionOptions,
  ): Promise<BrokerExecuteResponse> {
    const conversationId = options.conversationId?.trim() || error.approvalContext?.threadId?.trim() || '';
    if (!conversationId) {
      throw new VaultBrokerError(
        'approval_unavailable',
        'Vault approval requires an active conversation thread to open a Decide card. Nothing was sent.',
        403,
      );
    }
    const approvalClient = this.approvalClientProvider();
    if (!approvalClient) {
      throw new VaultBrokerError(
        'approval_unavailable',
        'Vault approval client is not configured in this runtime. Nothing was sent.',
        403,
      );
    }
    if (options.signal?.aborted) {
      throw new VaultBrokerError(
        'approval_expired',
        'Vault approval was cancelled before execution. Nothing was sent.',
        403,
      );
    }

    const channel = options.channel?.trim() || 'sulla-desktop';
    const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : this.defaultTimeoutMs;
    const decisionRequest = this.buildDecisionRequest(operationId, error, options, conversationId, channel);
    const decisionPort = this.decisionPortProvider();

    let handle: ToolDecisionHandle;
    try {
      handle = await decisionPort.request(decisionRequest, timeoutMs, options.signal);
    } catch (requestError) {
      if (options.signal?.aborted) {
        throw new VaultBrokerError(
          'approval_expired',
          'Vault approval was cancelled before execution. Nothing was sent.',
          403,
        );
      }
      throw new VaultBrokerError(
        'approval_unavailable',
        requestError instanceof Error && requestError.message
          ? requestError.message
          : 'Approval is unavailable in this runtime. Nothing was sent.',
        403,
      );
    }

    const outcome = options.humanWaitScope
      ? await options.humanWaitScope.whileWaitingOnHuman(handle.result)
      : await handle.result;

    if (outcome.status === 'approved') {
      if (options.signal?.aborted) {
        throw new VaultBrokerError(
          'approval_expired',
          'Vault approval was cancelled before execution. Nothing was sent.',
          403,
        );
      }
      let minted: Awaited<ReturnType<VaultApprovalClientPort['approve']>>;
      try {
        minted = options.signal
          ? await approvalClient.approve(operationId, options.signal)
          : await approvalClient.approve(operationId);
      } catch (approveError) {
        if (options.signal?.aborted) {
          throw new VaultBrokerError(
            'approval_expired',
            'Vault approval was cancelled before execution. Nothing was sent.',
            403,
          );
        }
        if (approveError instanceof VaultBrokerError) {
          if (approveError.code === 'approval_not_pending') {
            throw new VaultBrokerError(
              'approval_expired',
              'Vault approval request expired before confirmation. Nothing was sent.',
              403,
            );
          }
          if (approveError.code === 'vault_locked' || approveError.status === 423) {
            throw approveError;
          }
          if (approveError.status >= 400 && approveError.status < 500) {
            const safeMessage = this.scrubSecrets(approveError.message || '');
            throw new VaultBrokerError(
              'approval_rejected',
              safeMessage || 'Vault approval was rejected. Nothing was sent.',
              403,
            );
          }
        }
        throw approveError;
      }
      const approvalId = typeof minted?.approvalId === 'string' ? minted.approvalId.trim() : '';
      if (!approvalId) {
        throw new VaultBrokerError(
          'approval_rejected',
          'Vault approval token was rejected or expired. Nothing was sent.',
          403,
        );
      }
      if (options.signal?.aborted) {
        throw new VaultBrokerError(
          'approval_expired',
          'Vault approval was cancelled before execution. Nothing was sent.',
          403,
        );
      }
      try {
        return await options.execute(approvalId);
      } catch (retryError) {
        if (retryError instanceof VaultApprovalRequiredError) {
          throw new VaultBrokerError(
            'approval_rejected',
            'Vault approval token was rejected or expired. Nothing was sent.',
            403,
          );
        }
        throw retryError;
      }
    }

    if (outcome.status === 'denied') {
      throw new VaultBrokerError(
        'approval_denied',
        'Human denied this Vault request in Decide. Nothing was sent.',
        403,
      );
    }

    throw new VaultBrokerError(
      'approval_expired',
      'Vault approval request expired before confirmation. Nothing was sent.',
      403,
    );
  }

  private buildDecisionRequest(
    operationId: string,
    error: VaultApprovalRequiredError,
    options: VaultAskFirstExecutionOptions,
    conversationId: string,
    channel: string,
  ): ToolDecisionRequest {
    const summary = this.resolveSummary(error, options);
    const title = this.buildTitle(summary, options.integrationLabel);
    const toolName = this.buildToolName(summary, options.toolName);
    const reason = this.buildReason(summary);
    const command = this.buildCommand(summary);
    const payload: DecisionPayload = {
      vaultAskFirst: true,
      operationId,
      ...(summary.integrationId ? { integrationId: summary.integrationId } : {}),
      ...(summary.accountId ? { accountId: summary.accountId } : {}),
      ...(summary.itemId ? { itemId: summary.itemId } : {}),
      ...(summary.host ? { host: summary.host } : {}),
      method: summary.method,
      path: summary.path,
      ...(summary.action ? { action: summary.action } : {}),
    };

    return {
      kind: 'approval',
      conversationId,
      channel,
      title,
      toolName,
      approvalPresentation: {
        reason,
        command,
        origin: { kind: 'vault_ask_first' },
      },
      payload,
    };
  }

  private resolveSummary(
    error: VaultApprovalRequiredError,
    options: VaultAskFirstExecutionOptions,
  ): ResolvedApprovalSummary {
    const ctx: VaultApprovalContext | undefined = error.approvalContext;
    const req = error.request;
    const fallback = options.fallbackRequest;
    const parsedUrl = this.safeParseUrl(req?.url ?? fallback?.url);

    const integrationId = this.cleanOptional(ctx?.integrationId ?? req?.ref?.integrationId ?? fallback?.ref?.integrationId);
    const accountId = this.cleanOptional(ctx?.accountId ?? req?.ref?.accountId ?? fallback?.ref?.accountId);
    const itemId = this.cleanOptional(ctx?.itemId ?? req?.ref?.itemId ?? fallback?.ref?.itemId);
    const itemName = this.cleanOptional(ctx?.itemName);
    const requesterAgentId = this.cleanOptional(ctx?.requesterAgentId ?? req?.claims?.agent_id) ?? 'agent';
    const action = this.cleanOptional(ctx?.action ?? req?.operation);
    const method = (this.cleanOptional(ctx?.method ?? req?.method ?? fallback?.method) ?? 'POST').toUpperCase();
    const host = this.cleanOptional(ctx?.host ?? parsedUrl?.host) ?? '';
    const rawPath = ctx?.path ?? parsedUrl?.pathname ?? '/';
    const pathOnly = rawPath.split('?')[0] || '/';
    const path = this.scrubSecrets(pathOnly) || '/';
    const summaryText = this.cleanOptional(ctx?.summary);

    const details = this.collectSafeDetails(ctx, options.safeDetails, parsedUrl);

    return {
      integrationId,
      accountId,
      itemId,
      itemName,
      requesterAgentId,
      action,
      method,
      host,
      path,
      summary: summaryText,
      details,
    };
  }

  private collectSafeDetails(
    ctx: VaultApprovalContext | undefined,
    safeDetails: Readonly<Record<string, string>> | undefined,
    parsedUrl: URL | undefined,
  ): Array<readonly [string, string]> {
    const merged = new Map<string, string>();
    const addEntry = (rawKey: string, rawValue: unknown) => {
      if (merged.size >= MAX_DETAIL_ENTRIES) return;
      const key = this.scrubSecrets(rawKey);
      if (!key || this.isSecretKey(key)) return;
      if (rawValue === undefined || rawValue === null) return;
      const value = this.truncate(this.scrubSecrets(String(rawValue)), MAX_DETAIL_VALUE_LENGTH);
      if (!value) return;
      merged.set(key, value);
    };

    if (ctx?.changes) {
      for (const [key, value] of Object.entries(ctx.changes)) {
        addEntry(key, value);
      }
    }
    if (safeDetails) {
      for (const [key, value] of Object.entries(safeDetails)) {
        if (!merged.has(key)) addEntry(key, value);
      }
    }
    if (ctx?.effectiveEnvironment || ctx?.selectedEnvironment) {
      const env = ctx.effectiveEnvironment ?? ctx.selectedEnvironment;
      if (env && !merged.has('environment')) addEntry('environment', env);
    }
    const queryString = ctx?.query?.trim() || (parsedUrl?.search ? parsedUrl.search.slice(1) : '');
    if (queryString) {
      const params = new URLSearchParams(queryString.startsWith('?') ? queryString.slice(1) : queryString);
      for (const [key, value] of params.entries()) {
        if (!merged.has(key)) addEntry(key, value);
      }
    }

    return [...merged.entries()];
  }

  private buildTitle(summary: ResolvedApprovalSummary, integrationLabelOverride?: string): string {
    const label = this.cleanOptional(integrationLabelOverride);
    let title: string;
    if (label) {
      title = summary.accountId
        ? `Approve ${ label } action (${ summary.accountId })`
        : `Approve ${ label } action`;
    } else if (summary.integrationId) {
      title = summary.accountId
        ? `Approve Vault access (${ summary.integrationId } / ${ summary.accountId })`
        : `Approve Vault access (${ summary.integrationId })`;
    } else if (summary.itemName || summary.itemId) {
      title = `Approve Vault item (${ summary.itemName ?? summary.itemId })`;
    } else {
      title = 'Approve Vault request';
    }
    return this.truncate(this.scrubSecrets(title), MAX_TITLE_LENGTH);
  }

  private buildToolName(summary: ResolvedApprovalSummary, toolNameOverride?: string): string {
    const explicit = this.cleanOptional(toolNameOverride);
    if (explicit) return explicit;
    if (summary.integrationId && summary.action) {
      return this.scrubSecrets(`${ summary.integrationId }_${ summary.action }`);
    }
    return 'vault_broker';
  }

  private buildReason(summary: ResolvedApprovalSummary): string {
    const target = summary.integrationId
      ? (summary.accountId ? `${ summary.integrationId } / ${ summary.accountId }` : summary.integrationId)
      : (summary.itemName || summary.itemId ? `Vault item "${ summary.itemName ?? summary.itemId }"` : 'Vault credential');
    const endpoint = summary.host ? `https://${ summary.host }${ summary.path }` : summary.path;
    const actionPart = summary.action ? ` (${ summary.action })` : '';
    const parts: string[] = [
      `Agent "${ summary.requesterAgentId }" requested ${ target }${ actionPart }: ${ summary.method } ${ endpoint }.`,
    ];
    if (summary.summary) {
      parts.push(summary.summary);
    }
    if (summary.details.length > 0) {
      const rendered = summary.details.map(([key, value]) => `${ key }=${ value }`).join(', ');
      parts.push(`Details: ${ rendered }.`);
    }
    return this.scrubSecrets(parts.join(' '));
  }

  private buildCommand(summary: ResolvedApprovalSummary): string {
    const endpoint = summary.host ? `https://${ summary.host }${ summary.path }` : summary.path;
    const base = `${ summary.method } ${ endpoint }`;
    if (summary.details.length === 0) {
      return this.scrubSecrets(base);
    }
    const params = summary.details.map(([key, value]) => `${ key }=${ value }`).join(' ');
    return this.scrubSecrets(`${ base } ${ params }`);
  }

  private safeParseUrl(rawUrl: string | undefined): URL | undefined {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return undefined;
    try {
      return new URL(rawUrl);
    } catch {
      return undefined;
    }
  }

  private isSecretKey(key: string): boolean {
    return SECRET_KEY_PATTERN.test(key.trim());
  }

  private cleanOptional(value: string | undefined | null): string | undefined {
    if (typeof value !== 'string') return undefined;
    const scrubbed = this.scrubSecrets(value);
    return scrubbed.length > 0 ? scrubbed : undefined;
  }

  private scrubSecrets(value: string): string {
    return value
      .replace(WHITESPACE_CONTROL_PATTERN, ' ')
      .replace(OTHER_CONTROL_PATTERN, '')
      .replace(AUTH_HEADER_PATTERN, 'authorization$1[REDACTED]')
      .replace(BASIC_AUTH_PATTERN, 'Basic [REDACTED]')
      .replace(BEARER_AUTH_PATTERN, 'Bearer [REDACTED]')
      .replace(TWILIO_API_KEY_SID_PATTERN, '[REDACTED]')
      .replace(KNOWN_SECRET_PREFIX_PATTERN, '[REDACTED]')
      .replace(KEY_VALUE_SECRET_PATTERN, '$1$2[REDACTED]')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  private truncate(value: string, maxLength: number): string {
    if (value.length <= maxLength) return value;
    return `${ value.slice(0, Math.max(0, maxLength - 3)) }...`;
  }
}
