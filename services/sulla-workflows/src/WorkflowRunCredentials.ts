// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { issueCapabilityToken } from '../../../packages/runtime-protocol/src/capabilityToken.js';

import type { WorkflowRunnerIdentity, WorkflowRunTokenRepository } from './Repositories/WorkflowRunTokenRepository.js';

export { PostgresWorkflowRunTokenRepository } from './Repositories/WorkflowRunTokenRepository.js';
export type { WorkflowRunnerIdentity, WorkflowRunTokenRepository } from './Repositories/WorkflowRunTokenRepository.js';

export interface ToolCapabilityOptions {
  /** Capability lifetime; defaults to {@link WorkflowRunCredentials.TOOL_CAPABILITY_TTL_SECONDS}. */
  ttlSeconds?: number;
}

export class WorkflowRunCredentials {
  /** Default lifetime of a per-call tool capability (unchanged from before VM exec support). */
  static readonly TOOL_CAPABILITY_TTL_SECONDS = 3600;
  /**
   * The tool API checks this signed capability at request entry. VM exec may run
   * longer than this TTL, so 120 seconds limits the capability's replay window;
   * it is not the execution deadline.
   */
  static readonly VM_EXEC_CAPABILITY_TTL_SECONDS = 120;

  constructor(
    private readonly repository: WorkflowRunTokenRepository,
    private readonly capabilitySigningKey: string | Buffer,
  ) {}

  async issueRunnerCredential(executionId: string): Promise<string> {
    const token = crypto.randomBytes(32).toString('base64url');
    await this.repository.create(this.hash(token), executionId);
    return token;
  }

  authenticateRunner(token: string): Promise<WorkflowRunnerIdentity | null> {
    return token ? this.repository.findActive(this.hash(token)) : Promise.resolve(null);
  }

  authenticateRunnerForAdmission(token: string): Promise<WorkflowRunnerIdentity | null> {
    return token && this.repository.findForAdmission
      ? this.repository.findForAdmission(this.hash(token))
      : Promise.resolve(null);
  }

  issueToolCapability(identity: WorkflowRunnerIdentity, scope: string, options: ToolCapabilityOptions = {}): string {
    if (!this.capabilitySigningKey) throw new Error('Workflow manager requires SULLA_CAPABILITY_SIGNING_KEY or SULLA_API_TOKEN');
    return issueCapabilityToken({
      sub:                   identity.subject,
      org_id:                identity.organizationId ?? undefined,
      agent_id:              `workflow:${ identity.executionId }`,
      workflow_execution_id: identity.executionId,
      scopes:                [scope],
      expiresInSeconds:      options.ttlSeconds ?? WorkflowRunCredentials.TOOL_CAPABILITY_TTL_SECONDS,
    }, this.capabilitySigningKey, 'sulla-workflow-manager');
  }

  private hash(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }
}
