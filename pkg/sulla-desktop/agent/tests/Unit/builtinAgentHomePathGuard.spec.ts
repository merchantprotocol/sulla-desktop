// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

class BuiltinAgentHomePathGuard {
  private readonly forbiddenPathPatterns = [
    /\/Users\/[^\/\s`'"]+/,
    /\/home\/[^\/\s`'"]+\//,
  ];

  constructor(private readonly agents: readonly unknown[]) {}

  violations(): string[] {
    return this.agents.flatMap((agent) => this.findAgentViolations(agent));
  }

  private findAgentViolations(agent: unknown): string[] {
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) {
      return [];
    }

    const agentFields = agent as Record<string, unknown>;
    const slug = typeof agentFields.slug === 'string' ? agentFields.slug : '<unknown>';
    const violations: string[] = [];
    this.walk(agentFields, '', slug, violations);
    return violations;
  }

  private walk(
    value: unknown,
    fieldPath: string,
    agentSlug: string,
    violations: string[],
  ): void {
    if (typeof value === 'string') {
      if (this.forbiddenPathPatterns.some((pattern) => pattern.test(value))) {
        violations.push(
          `agent ${this.redactHomePaths(agentSlug)} field ${this.redactHomePaths(fieldPath)} contains a hard-coded home path (name redacted)`,
        );
      }
      return;
    }

    if (Array.isArray(value)) {
      value.forEach((nestedValue, index) => {
        this.walk(nestedValue, `${fieldPath}[${index}]`, agentSlug, violations);
      });
      return;
    }

    if (value && typeof value === 'object') {
      for (const [key, nestedValue] of Object.entries(value)) {
        const nestedPath = fieldPath ? `${fieldPath}.${key}` : key;
        this.walk(nestedValue, nestedPath, agentSlug, violations);
      }
    }
  }

  private redactHomePaths(value: string): string {
    return this.forbiddenPathPatterns.reduce(
      (redacted, pattern) => redacted.replace(pattern, '[redacted-home-path]'),
      value,
    );
  }
}

describe('built-in agent home path guard', () => {
  it('keeps every string field free of hard-coded home paths', () => {
    // risk: privacy — a developer home path in a bundled prompt would ship to every user
    const builtinAgentsUrl = new URL('../../builtinAgents/builtin-agents.json', import.meta.url);
    const builtinAgents = JSON.parse(readFileSync(builtinAgentsUrl, 'utf8')) as {
      agents: unknown[];
    };
    const violations = new BuiltinAgentHomePathGuard(builtinAgents.agents).violations();

    expect(violations).toEqual([]);
  });
});
