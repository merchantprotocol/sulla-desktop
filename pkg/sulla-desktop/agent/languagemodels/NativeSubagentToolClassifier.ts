// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { NativeSubagentActivityRegistry } from '../app/Services/NativeSubagentActivityRegistry';

export interface NativeSubagentDescriptor { role: string | null; label: string | null }

/** Input keys that may name a sub-agent. Prompt/instruction text is never read. */
export const NATIVE_SUBAGENT_LABEL_KEYS = ['subagent_type', 'type', 'agent', 'role', 'agent_type', 'description', 'name', 'title'] as const;
const ROLE_KEYS = ['subagent_type', 'type', 'agent', 'role', 'agent_type'] as const;
const LABEL_KEYS = ['description', 'name', 'title'] as const;
const GENERIC_SUBAGENT_TOOL = /^(?:(?:invoke|run|spawn)_)?subagent$/i;

/** Recognises provider-native sub-agent tool calls; Sulla's own spawn_agent and MCP tools are excluded. */
export class NativeSubagentToolClassifier {
  classify(provider: string, toolName: string | undefined, input: unknown): NativeSubagentDescriptor | null {
    if (!toolName) return null;
    const name = toolName.trim();
    if (/^mcp__/i.test(name) || name.toLowerCase() === 'spawn_agent') return null;
    const matches = provider === 'claude-code'
      ? ['agent', 'task'].includes(name.toLowerCase())
      : GENERIC_SUBAGENT_TOOL.test(name);
    if (!matches) return null;
    const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
    return { role: this.first(record, ROLE_KEYS), label: this.first(record, LABEL_KEYS) };
  }

  /** Allowlisted copy of label-bearing input fields, safe to pass through tool-state events. */
  static labelInput(input: unknown): Record<string, string> | undefined {
    if (!input || typeof input !== 'object') return undefined;
    const record = input as Record<string, unknown>;
    const picked: Record<string, string> = {};
    for (const key of NATIVE_SUBAGENT_LABEL_KEYS) {
      const value = NativeSubagentActivityRegistry.sanitize(record[key]);
      if (value) picked[key] = value;
    }
    return Object.keys(picked).length ? picked : undefined;
  }

  private first(record: Record<string, unknown>, keys: readonly string[]): string | null {
    for (const key of keys) {
      const value = NativeSubagentActivityRegistry.sanitize(record[key]);
      if (value) return value;
    }
    return null;
  }
}
