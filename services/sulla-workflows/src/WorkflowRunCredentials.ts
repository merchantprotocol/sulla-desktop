// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { issueCapabilityToken } from '../../../packages/runtime-protocol/src/capabilityToken.js';

import type { WorkflowRunnerIdentity, WorkflowRunTokenRepository } from './Repositories/WorkflowRunTokenRepository.js';

export { PostgresWorkflowRunTokenRepository } from './Repositories/WorkflowRunTokenRepository.js';
export type { WorkflowRunnerIdentity, WorkflowRunTokenRepository } from './Repositories/WorkflowRunTokenRepository.js';

export class WorkflowRunCredentials {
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

  issueToolCapability(identity: WorkflowRunnerIdentity, scope: string): string {
    if (!this.capabilitySigningKey) throw new Error('Workflow manager requires SULLA_CAPABILITY_SIGNING_KEY or SULLA_API_TOKEN');
    return issueCapabilityToken({
      sub:                   identity.subject,
      org_id:                identity.organizationId ?? undefined,
      agent_id:              `workflow:${ identity.executionId }`,
      workflow_execution_id: identity.executionId,
      scopes:                [scope],
      // The gateway request itself is bounded to 120 seconds; keep its
      // downstream capability no longer-lived than that one tool call.
      expiresInSeconds:      120,
    }, this.capabilitySigningKey, 'sulla-workflow-manager');
  }

  private hash(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }
}
