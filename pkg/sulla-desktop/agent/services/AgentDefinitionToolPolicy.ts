// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** The custom agent definition is the only source of container tool limits. */
export class AgentDefinitionToolPolicy {
  definitionToolNames(metadata: unknown): string[] | null {
    if (!metadata || typeof metadata !== 'object') return null;
    const agent = (metadata as { agent?: unknown }).agent;
    if (!agent || typeof agent !== 'object') return null;
    const tools = (agent as { tools?: unknown }).tools;
    if (!Array.isArray(tools)) return null;

    const names = [...new Set(tools
      .filter((name): name is string => typeof name === 'string')
      .map(name => name.trim())
      .filter(Boolean))];
    // `exec` has historically exposed the full Sulla CLI catalog, even when
    // an agent definition also lists individual tools.
    if (names.includes('exec')) return null;
    return names.length ? names : null;
  }

  scopes(metadata: unknown): string[] {
    const tools = this.definitionToolNames(metadata);
    // Preserve the legacy CLI behavior: listing `exec` grants the full catalog.
    return !tools || tools.includes('exec') ? ['*'] : tools;
  }

  allows(metadata: unknown, toolName: string): boolean {
    const tools = this.definitionToolNames(metadata);
    return !tools || tools.includes('exec') || tools.includes(toolName);
  }
}
