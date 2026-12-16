// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentTranscriptWalletSeal } from '../../services/AgentTranscriptWalletSeal';
import { WalletCallIdRegistry } from '../../services/WalletCallIdRegistry';
import { WalletProvenanceFilter } from '../../services/WalletProvenanceFilter';

/** One agent_transcript_messages row as the transcript repository reads it. */
export interface TranscriptMaterialRow {
  id: string;
  eventType: string | null;
  role: string | null;
  rawEvent: unknown;
}

/** One transcript row rendered as reviewable material. Empty content means nothing worth review. */
export interface TranscriptMaterialEntry {
  role: 'user' | 'assistant' | 'tool';
  kind: 'message' | 'tool';
  content: string;
  toolName: string | null;
}

export interface TranscriptMaterialLimits {
  /** Most characters of a tool call's arguments kept in the material. */
  maxToolArgsChars: number;
  /** Most characters of a tool result kept in the material. */
  maxToolResultChars: number;
}

export const DEFAULT_TRANSCRIPT_MATERIAL_LIMITS: Readonly<TranscriptMaterialLimits> = Object.freeze({
  maxToolArgsChars:   300,
  maxToolResultChars: 600,
});

/** Builds the crypto-wallet seal a transcript read applies before any event becomes material. */
export interface TranscriptWalletSealFactory {
  create(): AgentTranscriptWalletSeal;
}

/** A fresh in-memory seal per read: never mutates the app's shared, persisted wallet call-id registry. */
export class InMemoryTranscriptWalletSealFactory implements TranscriptWalletSealFactory {
  create(): AgentTranscriptWalletSeal {
    return new AgentTranscriptWalletSeal(new WalletProvenanceFilter(new WalletCallIdRegistry()));
  }
}

/**
 * Claude Code tool_use ids seen while mapping one thread, so a tool_result can
 * be labelled with (and sealed by) the name of the call it answers. Wallet or
 * crypto calls are tracked separately and may be seeded with ids from earlier
 * pages, so a result whose call was on a previous page is still dropped.
 */
export class TranscriptToolUseIndex {
  private readonly names = new Map<string, string>();
  private readonly walletIds: Set<string>;

  constructor(priorWalletToolUseIds: readonly string[] = []) {
    this.walletIds = new Set(priorWalletToolUseIds.map(String).filter(Boolean));
  }

  remember(id: string, name: string, wallet: boolean): void {
    if (!id) return;
    this.names.set(id, name);
    if (wallet) this.walletIds.add(id);
  }

  isWallet(id: string): boolean {
    return !!id && this.walletIds.has(id);
  }

  nameOf(id: string): string | null {
    return this.names.get(id) ?? null;
  }
}

/**
 * Turns persisted transcript events of a job thread into the role + text
 * material the domain writers review: user and assistant messages, Claude
 * Code / Codex tool calls rendered compactly (name + trimmed arguments) and
 * tool results trimmed to a bounded length, so one huge result cannot blow
 * the writer's prompt. Thinking blocks, stream deltas, system and usage
 * events are never material.
 *
 * Crypto-wallet seal: rows were sealed on ingest; every event is sealed again
 * here with the thread's saved wallet call ids (agent_transcript_cursors), and
 * any tool whose name mentions a wallet or crypto is dropped outright, so no
 * wallet call or result ever reaches a writer. The caller passes the ids of
 * wallet/crypto tool calls on earlier pages, so a result that lands on the
 * next page is dropped too.
 */
export class TranscriptMaterialEventMapper {
  private static readonly WALLET_TOOL_NAME = /wallet|crypto/i;

  private readonly limits: TranscriptMaterialLimits;

  constructor(
    private readonly seals: TranscriptWalletSealFactory = new InMemoryTranscriptWalletSealFactory(),
    limits: Partial<TranscriptMaterialLimits> = {},
  ) {
    this.limits = { ...DEFAULT_TRANSCRIPT_MATERIAL_LIMITS, ...limits };
  }

  /**
   * Map rows of one thread, oldest first. Always returns one entry per row (in
   * order) so the caller's seq range covers every row read; rows that are not
   * material, or were sealed away, map to empty content.
   */
  map(
    threadId: string, rows: readonly TranscriptMaterialRow[], walletCallIds: readonly string[], priorWalletToolUseIds: readonly string[] = [],
  ): TranscriptMaterialEntry[] {
    const seal = this.seals.create();
    seal.restore(threadId, walletCallIds);
    const toolNames = new TranscriptToolUseIndex(priorWalletToolUseIds);

    return rows.map(row => {
      const event = this.record(row.rawEvent);
      if (!event) return this.empty();
      const sealed = seal.seal(threadId, event);
      if (!sealed.event) return this.empty();

      return this.entry(row, sealed.event, toolNames);
    });
  }

  private entry(row: TranscriptMaterialRow, event: Record<string, unknown>, toolNames: TranscriptToolUseIndex): TranscriptMaterialEntry {
    const type = String(row.eventType ?? event.type ?? '');
    if (type === 'message') return this.message(row, event);
    if (type === 'tool_call') return this.sullaToolCall(event);
    if (type === 'cli_event') return this.cliEvent(this.record(event.event), toolNames);

    return this.empty();
  }

  private message(row: TranscriptMaterialRow, event: Record<string, unknown>): TranscriptMaterialEntry {
    const role = String(row.role ?? event.role ?? '');
    if (role !== 'user' && role !== 'assistant') return this.empty();

    return { role: role as 'user' | 'assistant', kind: 'message', content: this.plainText(event.content), toolName: null };
  }

  /** A Sulla tool call logged with its result in one event. */
  private sullaToolCall(event: Record<string, unknown>): TranscriptMaterialEntry {
    const name = this.text(event.toolName) || 'tool';
    if (this.isWalletTool(name)) return this.empty();
    const call = `[tool call ${ name }] ${ this.clip(this.compact(event.args), this.limits.maxToolArgsChars) }`.trim();
    const result = event.result === undefined ? '' : `\n[tool result ${ name }] ${ this.clip(this.compact(event.result), this.limits.maxToolResultChars) }`;

    return { role: 'tool', kind: 'tool', content: `${ call }${ result }`, toolName: name };
  }

  private cliEvent(inner: Record<string, unknown> | null, toolNames: TranscriptToolUseIndex): TranscriptMaterialEntry {
    if (!inner) return this.empty();
    const type = this.text(inner.type);
    if (type === 'assistant') return this.claudeAssistant(this.record(inner.message), toolNames);
    if (type === 'user') return this.claudeToolResults(this.record(inner.message), toolNames);
    if (type === 'item.completed') return this.codexItem(this.record(inner.item));

    return this.empty();
  }

  /** Claude Code assistant event: text and tool_use blocks; thinking is never material. */
  private claudeAssistant(message: Record<string, unknown> | null, toolNames: TranscriptToolUseIndex): TranscriptMaterialEntry {
    const parts: string[] = [];
    let onlyTools = true;
    let lastTool: string | null = null;
    for (const block of this.blocks(message?.content)) {
      const blockType = this.text(block.type);
      if (blockType === 'text') {
        const text = this.text(block.text);
        if (text) {
          parts.push(text);
          onlyTools = false;
        }
      } else if (blockType === 'tool_use') {
        const name = this.text(block.name) || 'tool';
        const wallet = this.isWalletTool(name);
        toolNames.remember(this.text(block.id), name, wallet);
        if (wallet) continue;
        parts.push(`[tool call ${ name }] ${ this.clip(this.compact(block.input), this.limits.maxToolArgsChars) }`.trim());
        lastTool = name;
      }
    }
    if (!parts.length) return this.empty();

    return onlyTools
      ? { role: 'tool', kind: 'tool', content: parts.join('\n'), toolName: lastTool }
      : { role: 'assistant', kind: 'message', content: parts.join('\n'), toolName: null };
  }

  /** Claude Code user event: only tool_result blocks are material (string prompts duplicate the user message event). */
  private claudeToolResults(message: Record<string, unknown> | null, toolNames: TranscriptToolUseIndex): TranscriptMaterialEntry {
    const parts: string[] = [];
    let lastTool: string | null = null;
    for (const block of this.blocks(message?.content)) {
      if (this.text(block.type) !== 'tool_result') continue;
      const toolUseId = this.text(block.tool_use_id);
      if (toolNames.isWallet(toolUseId)) continue;
      const name = toolNames.nameOf(toolUseId) ?? 'tool';
      if (this.isWalletTool(name)) continue;
      parts.push(`[tool result ${ name }] ${ this.clip(this.plainText(block.content), this.limits.maxToolResultChars) }`);
      lastTool = name;
    }
    if (!parts.length) return this.empty();

    return { role: 'tool', kind: 'tool', content: parts.join('\n'), toolName: lastTool };
  }

  /** Codex item.completed: agent prose and shell commands with trimmed output. */
  private codexItem(item: Record<string, unknown> | null): TranscriptMaterialEntry {
    if (!item) return this.empty();
    const type = this.text(item.type);
    if (type === 'agent_message') return { role: 'assistant', kind: 'message', content: this.text(item.text), toolName: null };
    if (type === 'command_execution') {
      const command = this.clip(this.text(item.command), this.limits.maxToolArgsChars);
      const exit = item.exit_code === undefined || item.exit_code === null ? '' : ` (exit ${ String(item.exit_code) })`;
      const output = this.clip(this.text(item.aggregated_output), this.limits.maxToolResultChars);

      return {
        role: 'tool', kind: 'tool', content: `[tool call shell] ${ command }${ exit }${ output ? `\n[tool result shell] ${ output }` : '' }`, toolName: 'shell',
      };
    }
    if (type === 'mcp_tool_call') {
      const name = [this.text(item.server), this.text(item.tool)].filter(Boolean).join('/') || 'mcp';
      if (this.isWalletTool(name)) return this.empty();

      return {
        role: 'tool', kind: 'tool', content: `[tool call ${ name }] ${ this.clip(this.compact(item.arguments), this.limits.maxToolArgsChars) }`.trim(), toolName: name,
      };
    }

    return this.empty();
  }

  private isWalletTool(name: string): boolean {
    return TranscriptMaterialEventMapper.WALLET_TOOL_NAME.test(name);
  }

  private blocks(content: unknown): Record<string, unknown>[] {
    if (!Array.isArray(content)) return [];

    return content.map(block => this.record(block)).filter((block): block is Record<string, unknown> => block !== null);
  }

  /** String content as is; block arrays as their text parts. */
  private plainText(content: unknown): string {
    if (typeof content === 'string') return content.trim();
    if (Array.isArray(content)) {
      return this.blocks(content)
        .map(block => (this.text(block.type) === 'text' ? this.text(block.text) : ''))
        .filter(Boolean)
        .join('\n');
    }

    return '';
  }

  /** One-line JSON (or the string itself) for tool arguments and results. */
  private compact(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
    try {
      return JSON.stringify(value) ?? '';
    } catch {
      return '';
    }
  }

  private clip(value: string, max: number): string {
    return value.length > max ? `${ value.slice(0, max) } [… ${ value.length - max } chars omitted]` : value;
  }

  private text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
  }

  private record(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  }

  private empty(): TranscriptMaterialEntry {
    return { role: 'tool', kind: 'tool', content: '', toolName: null };
  }
}
