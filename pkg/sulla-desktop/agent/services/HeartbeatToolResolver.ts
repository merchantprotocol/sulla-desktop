// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentGraphState } from '../nodes/Graph';

type AgentConfig = AgentGraphState['metadata']['agent'];

interface ToolRegistryPort {
  getSlimPrimaryLLMTools(): Promise<any[]>;
  getToolNamesForCategory(category: string): string[];
  getToolNames(): string[];
  convertToolToLLM(name: string): Promise<any>;
}

export interface ResolvedHeartbeatTools {
  allowedToolNames: string[];
  llmTools: any[];
}

/** Applies the same chat agent tool policy to Heartbeat without removing interactive tools. */
export class HeartbeatToolResolver {
  constructor(private readonly toolRegistry: ToolRegistryPort) {}

  async resolve(agentConfig: AgentConfig): Promise<ResolvedHeartbeatTools> {
    const configuredTools = agentConfig?.tools;
    if (!Array.isArray(configuredTools) || configuredTools.length === 0) {
      const slimTools = await this.toolRegistry.getSlimPrimaryLLMTools();
      return {
        allowedToolNames: slimTools.map(tool => tool.function.name),
        llmTools: slimTools,
      };
    }

    // BaseNode applies an agent's allowlist and then adds the standard meta tools.
    const allowlist = new Set([...configuredTools, ...this.toolRegistry.getToolNamesForCategory('meta')]);
    const registered = new Set(this.toolRegistry.getToolNames());
    const allowedToolNames = [...allowlist].filter(name => registered.has(name));
    const llmTools = await Promise.all(allowedToolNames.map(name => this.toolRegistry.convertToolToLLM(name)));
    return { allowedToolNames, llmTools };
  }
}
