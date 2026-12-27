// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { effectiveAgentRunLocation } from '@pkg/backend/sullaRuntime/state';

import { WorkspaceNeedPolicy } from './WorkspaceNeedPolicy';
import type {
  WorkspaceLaunchKind, WorkspaceNeed, WorkspaceNeedDecision, WorkspaceNeedDefinitionFacts,
} from './WorkspaceNeedPolicy';

/** `agentDefinitionService` (or a fake): the stored definition for a slug, `null` when there is none. */
export interface LaunchWorkspaceDefinitionSource {
  findBySlug(slug: string): Promise<WorkspaceNeedDefinitionFacts | null | undefined>;
}

/** Turns a stored run location into the one this app actually uses (`vm` becomes `container` under sulla-runtime). */
export type RunLocationNormalizer = (location: string) => string;

/** The launch facts callers already have: spawn_agent's task fields, or the job task record on a dormant wake. */
export interface LaunchWorkspaceRequest {
  kind:        WorkspaceLaunchKind;
  /** The agent definition slug; missing for the default agent. */
  agentSlug?:  string | null;
  /** spawn_agent `sandboxed`. */
  sandboxed?:  boolean | null;
  repo?:       string | null;
  branch?:     string | null;
  /** spawn_agent `workspace` (`code` | `none`). */
  workspace?:  WorkspaceNeed | null;
  /** spawn_agent `runLocation` for this run; wins over the definition's. */
  runLocation?: string | null;
}

/**
 * Per launch: loads the agent definition and asks WorkspaceNeedPolicy for
 * the workspace decision (S2 plan §1). Passes the EFFECTIVE run location,
 * as the policy requires. When the definition cannot be loaded (lookup
 * throws, or a named agent has no row), it decides `sandboxed`: today's own
 * container, never a shared workspace on a guess.
 */
export class LaunchWorkspaceDecider {
  constructor(
    private readonly definitions: LaunchWorkspaceDefinitionSource,
    private readonly policy: WorkspaceNeedPolicy = new WorkspaceNeedPolicy(),
    private readonly normalizeRunLocation: RunLocationNormalizer = effectiveAgentRunLocation,
  ) {}

  async decide(request: LaunchWorkspaceRequest): Promise<WorkspaceNeedDecision> {
    const slug = typeof request.agentSlug === 'string' ? request.agentSlug.trim() : '';
    let definition: WorkspaceNeedDefinitionFacts | null = null;
    // Memory writers never get a workspace; their definition is irrelevant (policy rule 1).
    if (slug && request.kind !== 'memory-writer') {
      try {
        definition = (await this.definitions.findBySlug(slug)) ?? null;
      } catch (error) {
        return this.unavailable(`agent definition ${ slug } could not be loaded (${ (error as Error).message })`);
      }
      if (!definition) return this.unavailable(`agent definition ${ slug } not found`);
    }
    const storedLocation = this.text(request.runLocation) ?? this.text(definition?.run_location);
    return this.policy.decide(
      { ...(definition ?? {}), slug: slug || definition?.slug || null, run_location: storedLocation ? this.normalizeRunLocation(storedLocation) : null },
      {
        kind:              request.kind,
        sandboxedOverride: typeof request.sandboxed === 'boolean' ? request.sandboxed : null,
        workspaceOverride: request.workspace ?? null,
        repo:              request.repo ?? null,
        branch:            request.branch ?? null,
      },
    );
  }

  private unavailable(detail: string): WorkspaceNeedDecision {
    return { mode: 'sandboxed', rule: 'sandboxed', reason: `definition unavailable: ${ detail }; own container as today` };
  }

  private text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }
}
