// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  BirchAuthError,
  BirchErrorSanitizer,
  BirchValidationError,
  birchClientRegistry,
  type BirchMcpClient,
} from '../../integrations/birch/index';
import { BaseTool, type ToolResponse } from '../base';
import type { ToolExecutionContext } from '../executionContext';

export interface BirchToolClientProvider {
  getClient(): BirchMcpClient;
}

export interface BirchFormattedError {
  code: string;
  message: string;
  status?: number;
  retry_after?: string;
  reconnect_required: boolean;
  details?: Record<string, unknown>;
}

/**
 * Abstract OOP base class for all first-class `sulla birch/*` CLI tools.
 * Injects BirchClientRegistry and BirchErrorSanitizer, enforces verified
 * execution context on authenticated operations, and formats secret-free
 * structured JSON responses and actionable errors.
 */
export abstract class BirchToolBase extends BaseTool {
  protected readonly clientProvider: BirchToolClientProvider;
  protected readonly sanitizer: BirchErrorSanitizer;

  constructor(
    clientProvider: BirchToolClientProvider = birchClientRegistry,
    sanitizer: BirchErrorSanitizer = new BirchErrorSanitizer(),
  ) {
    super();
    this.clientProvider = clientProvider;
    this.sanitizer = sanitizer;
    this.metadata = { ...this.metadata, category: 'birch' };
  }

  protected getClient(): BirchMcpClient {
    return this.clientProvider.getClient();
  }

  protected requireExecutionContext(): ToolExecutionContext {
    if (!this.executionContext) {
      throw new BirchAuthError(
        'missing_execution_context',
        'Birch tool requires a verified execution context.',
        { status: 403, reconnectRequired: false },
      );
    }
    return this.executionContext;
  }

  protected extractOptionalAccountId(input: Record<string, unknown>): string | undefined {
    if (!('account_id' in input) || input.account_id === undefined) {
      return undefined;
    }
    if (typeof input.account_id !== 'string' || input.account_id.trim() === '') {
      throw new BirchValidationError(
        'invalid_account_id',
        'Birch account_id must be a non-empty string when provided.',
      );
    }
    return input.account_id.trim();
  }

  protected resolveAbortSignal(): AbortSignal | undefined {
    const metadata = (this.state as { metadata?: { options?: { abort?: { signal?: AbortSignal } } } } | null)?.metadata;
    const signals = [this.approvalSignal, metadata?.options?.abort?.signal].filter(
      (candidate): candidate is AbortSignal => Boolean(candidate),
    );
    return signals.length > 0 ? AbortSignal.any(signals) : undefined;
  }

  protected formatSuccess<T>(payload: T): ToolResponse {
    return {
      successBoolean: true,
      responseString: JSON.stringify(payload, null, 2),
    };
  }

  protected formatError(error: unknown, fallbackMessage = 'Birch MCP request failed.'): ToolResponse {
    const safe = this.sanitizer.sanitizeError(error, fallbackMessage);
    const formatted: BirchFormattedError = {
      code:               safe.code,
      message:            safe.message,
      ...(safe.status !== undefined ? { status: safe.status } : {}),
      ...(safe.retryAfter !== undefined ? { retry_after: safe.retryAfter } : {}),
      reconnect_required: safe.reconnectRequired,
      ...(safe.details !== undefined ? { details: safe.details } : {}),
    };
    return {
      successBoolean: false,
      responseString: JSON.stringify({ error: formatted }, null, 2),
      ...(safe.status !== undefined ? { status: safe.status } : {}),
      ...(safe.retryAfter !== undefined ? { retryAfter: safe.retryAfter } : {}),
    };
  }
}
