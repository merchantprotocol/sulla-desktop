// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Detects the exact `sulla-tools` 401 revoked / lifecycle-not-live error
 * envelope (`packages/runtime-protocol/src/capabilityToken.ts` +
 * `services/sulla-tools/src/index.ts` / `IntegrationProxyRouteHandler.ts`)
 * when it arrives as plain tool output rather than a thrown transport error.
 *
 * Matches only the structured `sulla-tools` JSON error shape (`success: false`,
 * `error.code === "revoked"`, `error.message` matching lifecycle-not-live) inside
 * tool outputs, never bare prose or source code discussing the message.
 */
export class CapabilityRevocationDetector {
  static readonly REVOKED_CODE = 'revoked';
  static readonly LIFECYCLE_NOT_LIVE_MESSAGE =
    'Capability token belongs to an agent container lifecycle that is no longer live';

  private static readonly ENVELOPE_PATTERN =
    /\{[^{}]*"success"\s*:\s*false[^{}]*"error"\s*:\s*\{[^{}]*"code"\s*:\s*"revoked"[^{}]*"message"\s*:\s*"Capability token belongs to an agent container lifecycle that is no longer live"[^{}]*\}[^{}]*\}/i;

  private static readonly ENVELOPE_MESSAGE_FIRST_PATTERN =
    /\{[^{}]*"success"\s*:\s*false[^{}]*"error"\s*:\s*\{[^{}]*"message"\s*:\s*"Capability token belongs to an agent container lifecycle that is no longer live"[^{}]*"code"\s*:\s*"revoked"[^{}]*\}[^{}]*\}/i;

  /** True when a plain string contains the structured `sulla-tools` revoked envelope. */
  isRevokedText(text: string): boolean {
    if (!text || !text.includes('no longer live')) return false;
    const trimmed = text.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        if (this.matchesEnvelopeObject(JSON.parse(trimmed))) return true;
      } catch {
        // Fall through to embedded JSON matching (e.g., multiple lines or mixed command output).
      }
    }
    return CapabilityRevocationDetector.ENVELOPE_PATTERN.test(text)
      || CapabilityRevocationDetector.ENVELOPE_MESSAGE_FIRST_PATTERN.test(text);
  }

  /** True when an arbitrary tool output value contains the `sulla-tools` revoked envelope. */
  isRevokedEnvelope(value: unknown, depth = 0): boolean {
    if (value === null || value === undefined || depth > 5) return false;
    if (typeof value === 'string') return this.isRevokedText(value);
    if (Array.isArray(value)) {
      return value.some(entry => this.isRevokedEnvelope(entry, depth + 1));
    }
    if (typeof value !== 'object') return false;

    const record = value as Record<string, unknown>;
    if (this.matchesEnvelopeObject(record)) return true;

    // Common tool result wrappers (ToolResponse, CommandRunner, Claude/Codex blocks).
    if (typeof record.responseString === 'string' && this.isRevokedText(record.responseString)) return true;
    if (typeof record.text === 'string' && this.isRevokedText(record.text)) return true;
    if (typeof record.stdout === 'string' && this.isRevokedText(record.stdout)) return true;
    if (typeof record.stderr === 'string' && this.isRevokedText(record.stderr)) return true;
    if (typeof record.aggregated_output === 'string' && this.isRevokedText(record.aggregated_output)) return true;
    if (typeof record.output === 'string' && this.isRevokedText(record.output)) return true;
    if (record.result !== undefined && this.isRevokedEnvelope(record.result, depth + 1)) return true;
    if (record.error !== undefined && this.isRevokedEnvelope(record.error, depth + 1)) return true;
    if (record.content !== undefined && this.isRevokedEnvelope(record.content, depth + 1)) return true;

    return false;
  }

  /** True when a thrown error (or its cause chain) carries the lifecycle-not-live revocation. */
  isRevokedError(error: unknown): boolean {
    let current: any = error;
    for (let depth = 0; current && depth < 6; depth++) {
      if (this.matchesEnvelopeObject(current)) return true;
      if (current.code === CapabilityRevocationDetector.REVOKED_CODE
          && typeof current.message === 'string'
          && current.message.toLowerCase().includes('agent container lifecycle that is no longer live')) {
        return true;
      }
      if (typeof current.message === 'string' && this.isRevokedText(current.message)) return true;
      current = current.cause;
    }
    return false;
  }

  /**
   * Inspects one line from a container CLI provider's stdout stream (Claude Code
   * stream-json, Codex JSONL, CliAgent/Antigravity events). Checks ONLY tool
   * outputs, never assistant prose, user prompts, or reasoning events.
   */
  isRevokedProviderStreamLine(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('no longer live')) return false;
    if (!trimmed.startsWith('{')) return this.isRevokedText(trimmed);

    let parsed: any;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return this.isRevokedText(trimmed);
    }
    if (!parsed || typeof parsed !== 'object') return false;

    // Direct raw sulla-tools JSON envelope on stdout.
    if (this.matchesEnvelopeObject(parsed)) return true;

    // Claude Code stream-json: tool results arrive as `user` messages containing `tool_result` blocks.
    if (parsed.type === 'user') {
      const content = parsed.message?.content ?? parsed.content;
      if (Array.isArray(content)) {
        return content.some((block: any) => block?.type === 'tool_result' && this.isRevokedEnvelope(block.content));
      }
      return false;
    }

    // Codex `exec --json`: command/tool outputs arrive on `item.completed`.
    if (parsed.type === 'item.completed' && parsed.item && typeof parsed.item === 'object') {
      const item = parsed.item;
      const kind = item.item_type ?? item.type;
      if (kind === 'command_execution' || kind === 'mcp_tool_call') {
        return this.isRevokedEnvelope(item.aggregated_output)
          || this.isRevokedEnvelope(item.output)
          || this.isRevokedEnvelope(item.stdout)
          || this.isRevokedEnvelope(item.stderr)
          || this.isRevokedEnvelope(item.result)
          || this.isRevokedEnvelope(item.error);
      }
      return false;
    }

    // CliAgent / Antigravity structured tool events.
    if (parsed.toolEvent && typeof parsed.toolEvent === 'object') {
      return this.isRevokedEnvelope(parsed.toolEvent.result)
        || this.isRevokedEnvelope(parsed.toolEvent.error);
    }

    if (parsed.type === 'tool_result' || parsed.type === 'function_response' || parsed.type === 'tool_response') {
      return this.isRevokedEnvelope(parsed.content)
        || this.isRevokedEnvelope(parsed.result)
        || this.isRevokedEnvelope(parsed.output)
        || this.isRevokedEnvelope(parsed.error);
    }

    return false;
  }

  /**
   * Inspects ONLY tool-result messages appended at or after `fromIndex` during
   * the current graph attempt, so pre-existing history (e.g., an R7 chat that
   * was already stuck before the fix) never triggers false recovery.
   */
  isRevokedGraphMessages(messages: readonly unknown[], fromIndex: number): boolean {
    const start = Math.max(0, fromIndex);
    for (let index = start; index < messages.length; index++) {
      const message = messages[index] as Record<string, any> | null | undefined;
      if (!message || typeof message !== 'object') continue;
      if (message.role === 'tool' || message.metadata?.kind === 'tool_result') {
        if (this.isRevokedEnvelope(message.content)) return true;
        continue;
      }
      if (message.role === 'user' && Array.isArray(message.content)) {
        const matched = message.content.some(
          (block: any) => block?.type === 'tool_result' && this.isRevokedEnvelope(block.content),
        );
        if (matched) return true;
      }
    }
    return false;
  }

  private matchesEnvelopeObject(record: unknown): boolean {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
    const candidate = record as { success?: unknown; error?: unknown };
    if (candidate.success !== false || !candidate.error || typeof candidate.error !== 'object') return false;
    const error = candidate.error as { code?: unknown; message?: unknown };
    return error.code === CapabilityRevocationDetector.REVOKED_CODE
      && typeof error.message === 'string'
      && error.message.toLowerCase().includes('agent container lifecycle that is no longer live');
  }
}

/**
 * Line-buffered observer over a container provider CLI's stdout stream. Fires
 * `onDetected` once when a tool result contains the `sulla-tools`
 * revoked/lifecycle-not-live response, then stays quiet until `rearm()`.
 */
export class CapabilityRevocationStreamObserver {
  private static readonly MAX_BUFFERED_LINE_CHARS = 512 * 1024;
  private buffer = '';
  private triggered = false;

  constructor(
    private readonly detector: CapabilityRevocationDetector,
    private readonly onDetected: () => void,
  ) {}

  observeChunk(chunk: Buffer | string): void {
    if (this.triggered) return;
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (this.checkLine(line)) return;
      newline = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > CapabilityRevocationStreamObserver.MAX_BUFFERED_LINE_CHARS) {
      // Keep the tail in case a JSON object spans a huge line, without unbounded growth.
      this.buffer = this.buffer.slice(-CapabilityRevocationStreamObserver.MAX_BUFFERED_LINE_CHARS);
    }
  }

  /**
   * Watch again after a detection that turned out not to be this lifecycle's
   * own loss (an old/foreign token replayed, or a log that quotes the envelope).
   */
  rearm(): void {
    this.triggered = false;
  }

  flush(): void {
    if (this.triggered || !this.buffer) return;
    const remainder = this.buffer;
    this.buffer = '';
    this.checkLine(remainder);
  }

  private checkLine(line: string): boolean {
    if (!this.detector.isRevokedProviderStreamLine(line)) return false;
    this.triggered = true;
    this.buffer = '';
    this.onDetected();
    return true;
  }
}
