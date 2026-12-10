// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile } from 'node:child_process';

export interface AgentTaskLastState {
  capturedAt: number;
  message: {
    role: string;
    content?: unknown;
    name?: string;
    tool_call_id?: string;
    tool_calls?: unknown[];
    timestamp?: number;
  } | null;
}

/** Reads only the current Git branch; an unavailable or non-Git workspace stays explicitly unknown. */
export class AgentTaskWorkspaceInspector {
  async branch(workspacePath?: string): Promise<string | undefined> {
    if (!workspacePath?.trim()) return undefined;
    return await new Promise(resolve => {
      execFile('git', ['-C', workspacePath, 'branch', '--show-current'], { timeout: 3_000, maxBuffer: 16_384 }, (error, stdout) => {
        const branch = error ? '' : stdout.trim();
        resolve(branch || undefined);
      });
    });
  }
}

/** Stores one bounded last-message checkpoint, not a second transcript store. */
export class AgentTaskLastStateSnapshot {
  private static readonly MAX_VALUE_CHARS = 12_000;

  constructor(private readonly now: () => number = Date.now) {}

  capture(state: any): AgentTaskLastState {
    const message = Array.isArray(state?.messages) ? state.messages.at(-1) : undefined;
    if (!message || typeof message !== 'object') return { capturedAt: this.now(), message: null };
    return {
      capturedAt: this.now(),
      message: {
        role: typeof message.role === 'string' ? message.role : 'unknown',
        ...(message.content !== undefined ? { content: this.jsonValue(message.content) } : {}),
        ...(typeof message.name === 'string' ? { name: message.name } : {}),
        ...(typeof message.tool_call_id === 'string' ? { tool_call_id: message.tool_call_id } : {}),
        ...(Array.isArray(message.tool_calls)
          ? { tool_calls: message.tool_calls.slice(0, 4).map((call: unknown) => this.jsonValue(call, 2_000)) }
          : {}),
        ...(typeof message.timestamp === 'number' ? { timestamp: message.timestamp } : {}),
      },
    };
  }

  private jsonValue(value: unknown, maxChars = AgentTaskLastStateSnapshot.MAX_VALUE_CHARS): unknown {
    if (typeof value === 'string') return value.length <= maxChars ? value : `${ value.slice(0, maxChars) }… [truncated]`;
    try {
      const encoded = JSON.stringify(value);
      if (encoded === undefined) return String(value).slice(0, maxChars);
      if (encoded.length > maxChars) return `${ encoded.slice(0, maxChars) }… [truncated]`;
      return JSON.parse(encoded);
    } catch {
      const fallback = String(value);
      return fallback.length <= maxChars ? fallback : `${ fallback.slice(0, maxChars) }… [truncated]`;
    }
  }
}
