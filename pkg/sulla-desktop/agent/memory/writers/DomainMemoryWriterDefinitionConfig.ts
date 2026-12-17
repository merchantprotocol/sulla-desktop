// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Logging from '@pkg/utils/logging';
import { DomainWriterIdentity } from '../../../shared/DomainWriterIdentity';
import {
  DomainMemoryToolCatalog,
  type DomainMemoryToolName,
} from '../../tools/domainmemory/DomainMemoryToolCatalog';
import type { WriterEnabledGate, WriterLogger } from './DomainWriterContracts';

/** Subset of an agent definition row needed to govern the shared domain memory writer. */
export interface DomainWriterDefinitionRecord {
  slug?:           string | null;
  enabled?:        boolean | null;
  status?:         string | null;
  allowed_tools?:  readonly string[] | null;
  tools?:          readonly string[] | null;
  prompt_content?: string | null;
  model_slot?:     string | null;
}

/** Injectable lookup port for the shared domain memory writer definition. */
export interface DomainWriterDefinitionLookupPort {
  findBySlug(slug: string): Promise<DomainWriterDefinitionRecord | null>;
}

/** Resolved runtime configuration shared across all eight domain memory writers. */
export interface ResolvedDomainMemoryWriterConfig {
  readonly modelSlot:     'subconscious';
  readonly allowedTools:  readonly DomainMemoryToolName[];
  readonly promptContent: string | null;
}

/** Port exposed to container and runner coordinators so definition config can be stubbed cleanly. */
export interface DomainMemoryWriterDefinitionConfigPort extends WriterEnabledGate {
  resolveConfig(): Promise<ResolvedDomainMemoryWriterConfig>;
}

/** Lazy default lookup against AgentDefinitionService to avoid static import cycles with Graph.ts. */
class DefaultDomainWriterDefinitionLookup implements DomainWriterDefinitionLookupPort {
  async findBySlug(slug: string): Promise<DomainWriterDefinitionRecord | null> {
    const { agentDefinitionService } = await import('../../services/AgentDefinitionService');
    return agentDefinitionService.findBySlug(slug);
  }
}

/**
 * Loads shared enablement, tool allowlist, and optional prompt content for the
 * singleton domain memory writer from its single `agent_definitions` entry.
 *
 * Fail-closed on disabled, archived, missing, or transiently unreadable rows so
 * writers pause draining without dropping inbox rows or advancing bookmarks.
 * Always pins `modelSlot: 'subconscious'` and intersects configured tools with
 * `DomainMemoryToolCatalog.NAMES`.
 */
export class DomainMemoryWriterDefinitionConfig implements DomainMemoryWriterDefinitionConfigPort {
  private readonly definitions: DomainWriterDefinitionLookupPort;
  private readonly logger: WriterLogger;

  constructor(
    definitions: DomainWriterDefinitionLookupPort = new DefaultDomainWriterDefinitionLookup(),
    logger: WriterLogger = DomainMemoryWriterDefinitionConfig.defaultLogger(),
  ) {
    this.definitions = definitions;
    this.logger = logger;
  }

  /**
   * Fail-closed enabled check: returns false when the definition is missing,
   * disabled, archived, or transiently unreadable from Postgres.
   */
  async isEnabled(): Promise<boolean> {
    const definition = await this.lookupDefinition('enabled_check');
    if (!definition) return false;
    if (definition.enabled === false) return false;
    if (definition.status === 'archive') return false;
    return true;
  }

  /**
   * Resolves the single authoritative config shared by the container launch
   * state and every domain writer turn. Always intersects tools with the 6
   * canonical domain-memory tools (never allows `exec` or unrelated tools).
   */
  async resolveConfig(): Promise<ResolvedDomainMemoryWriterConfig> {
    const definition = await this.lookupDefinition('resolve_config');
    const configuredTools = definition?.allowed_tools ?? definition?.tools;
    const rawPrompt = definition?.prompt_content;
    const promptContent = typeof rawPrompt === 'string' && rawPrompt.trim().length > 0
      ? rawPrompt
      : null;

    return {
      modelSlot:     'subconscious',
      allowedTools:  DomainMemoryToolCatalog.intersectAllowed(configuredTools),
      promptContent,
    };
  }

  private async lookupDefinition(phase: 'enabled_check' | 'resolve_config'): Promise<DomainWriterDefinitionRecord | null> {
    try {
      return await this.definitions.findBySlug(DomainWriterIdentity.SLUG);
    } catch (error) {
      this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
        event: 'writer_definition_lookup_failed',
        slug:  DomainWriterIdentity.SLUG,
        phase,
        error: error instanceof Error ? error.message : String(error),
      }) }`);
      return null;
    }
  }

  private static defaultLogger(): WriterLogger {
    return {
      info: (...args: unknown[]) => Logging.background.info(args[0], ...args.slice(1)),
      warn: (...args: unknown[]) => Logging.background.warn(args[0], ...args.slice(1)),
    };
  }
}

/**
 * Composes multiple `WriterEnabledGate` instances with logical AND and
 * fail-closed error handling (e.g., `MemoryEngineWriterGate` +
 * `DomainMemoryWriterDefinitionConfig`).
 */
export class CompositeWriterEnabledGate implements WriterEnabledGate {
  private readonly gates: readonly WriterEnabledGate[];
  private readonly logger: WriterLogger;

  constructor(
    gates: readonly WriterEnabledGate[],
    logger: WriterLogger = CompositeWriterEnabledGate.defaultLogger(),
  ) {
    this.gates = [...gates];
    this.logger = logger;
  }

  async isEnabled(): Promise<boolean> {
    if (this.gates.length === 0) return false;
    for (const gate of this.gates) {
      try {
        if (!(await gate.isEnabled())) return false;
      } catch (error) {
        this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
          event: 'writer_enabled_gate_failed',
          error: error instanceof Error ? error.message : String(error),
        }) }`);
        return false;
      }
    }
    return true;
  }

  private static defaultLogger(): WriterLogger {
    return {
      info: (...args: unknown[]) => Logging.background.info(args[0], ...args.slice(1)),
      warn: (...args: unknown[]) => Logging.background.warn(args[0], ...args.slice(1)),
    };
  }
}
