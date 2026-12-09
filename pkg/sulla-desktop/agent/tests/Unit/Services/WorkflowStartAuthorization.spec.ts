// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import {
  WorkflowStartAuthorization,
  type WorkflowStartRepository,
} from '../../../../../../services/sulla-workflows/src/WorkflowStartAuthorization.js';
import type { RequestIdentity } from '../../../../../../services/sulla-workflows/src/auth.js';

interface TestWorkflow {
  id: string;
  enabled: boolean;
  status: string;
  location: string;
  owner_issuer: string;
  owner_subject: string;
  authority_id: string | null;
  organization_id: string | null;
  definition: { slug?: string; nodes: Array<{ data?: { config?: { workflowId?: string } } }> };
}

class InMemoryWorkflowStartRepository implements WorkflowStartRepository {
  constructor(private readonly workflows: TestWorkflow[]) {}

  async findEnabledDesktopWorkflow(identity: RequestIdentity, workflowId: string): Promise<TestWorkflow | null> {
    return this.workflows.find(workflow =>
      (workflow.id === workflowId || workflow.definition.slug === workflowId) && workflow.enabled &&
      workflow.status !== 'archive' && workflow.location === 'desktop' &&
      workflow.owner_issuer === identity.issuer && workflow.owner_subject === identity.subject &&
      workflow.authority_id === identity.authorityId && workflow.organization_id === identity.organizationId,
    ) ?? null;
  }
}

describe('workflow child start authorization', () => {
  it('allows an active runner to start an owned child not declared by its parent nodes', async() => {
    // risk: permissions — workflow child selection must not be limited to child ids declared by parent nodes.
    const identity: RequestIdentity = {
      kind: 'runner', issuer: 'urn:sulla:desktop', subject: 'fixture-owner', authorityId: null, organizationId: null,
      roles: [], groups: [], executionId: 'parent-execution',
    };
    const parent: TestWorkflow = {
      id: 'parent-workflow', enabled: true, status: 'production', location: 'desktop',
      owner_issuer: identity.issuer, owner_subject: identity.subject, authority_id: null, organization_id: null,
      definition: { nodes: [{ data: { config: { workflowId: 'declared-child' } } }] },
    };
    const child: TestWorkflow = {
      id: 'undeclared-child', enabled: true, status: 'production', location: 'desktop',
      owner_issuer: identity.issuer, owner_subject: identity.subject, authority_id: null, organization_id: null,
      definition: { nodes: [] },
    };
    const authorization = new WorkflowStartAuthorization(new InMemoryWorkflowStartRepository([parent, child]));

    await expect(authorization.findStartableWorkflow(identity, child.id, identity.executionId)).resolves.toMatchObject({ id: child.id });
  });

  it('still requires a runner start to remain linked to its own active execution', async() => {
    // risk: permissions — a runner credential cannot be used to claim a different parent execution.
    const identity: RequestIdentity = {
      kind: 'runner', issuer: 'urn:sulla:desktop', subject: 'fixture-owner', authorityId: null, organizationId: null,
      roles: [], groups: [], executionId: 'parent-execution',
    };
    const authorization = new WorkflowStartAuthorization(new InMemoryWorkflowStartRepository([]));

    await expect(authorization.findStartableWorkflow(identity, 'child', 'another-execution'))
      .rejects.toThrow('runner may only start an explicitly linked child workflow');
  });
});
