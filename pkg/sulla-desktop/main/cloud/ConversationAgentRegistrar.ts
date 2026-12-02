// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentRegistration } from '../../shared/conversationServerA2a';
import { LocalA2aAgentIdentity } from '../../agent/services/LocalA2aAgentIdentity';
import { A2aCloudError } from '../ConversationServersCloudClient';

export interface ConversationAgentRegistrarCloud {
  registerAgent(orgId: string, localAgentId: string, displayName: string): Promise<AgentRegistration>;
  archiveAgent(registrationId: string): Promise<void>;
}

export interface RoutableLocalAgent {
  localAgentId: string;
  displayName: string;
}

export interface EnabledRoutableLocalAgentSource {
  listEnabledRoutableAgents(): Promise<readonly RoutableLocalAgent[]>;
}

export interface ConversationOrgIdSource {
  listOrgIds(): Promise<readonly string[]>;
}

export interface LocalAgentRegistration {
  localAgentId: string;
  orgId: string;
}

export interface ConversationAgentRegistrarSyncPairResult {
  orgId: string;
  localAgentId: string;
  status: 'registered' | 'cached' | 'failed' | 'archived' | 'archive_failed';
  error?: string;
}

/** Registers only enabled local agents in member orgs and keeps a verified local identity cache. */
export class ConversationAgentRegistrar {
  private registrationsByPair = new Map<string, AgentRegistration>();
  private localAgentsByRegistration = new Map<string, LocalAgentRegistration>();
  private readonly loggedCloudUnreachableCauses = new Set<string>();
  private operationTail: Promise<void> = Promise.resolve();
  private snapshotReady = false;

  constructor(
    private readonly cloud: ConversationAgentRegistrarCloud,
    private readonly agents: EnabledRoutableLocalAgentSource,
    private readonly organizations: ConversationOrgIdSource,
    private readonly logger: Pick<Console, 'warn'> & Partial<Pick<Console, 'debug' | 'log'>> = console,
    private readonly identity: LocalA2aAgentIdentity = new LocalA2aAgentIdentity(),
  ) {}

  async syncAll(): Promise<ConversationAgentRegistrarSyncPairResult[]> {
    return this.serialize(() => this.syncAllSerialized());
  }

  private async syncAllSerialized(): Promise<ConversationAgentRegistrarSyncPairResult[]> {
    const [agents, orgIds] = await Promise.all([
      this.agents.listEnabledRoutableAgents(),
      this.organizations.listOrgIds(),
    ]);
    const nextByPair = new Map<string, AgentRegistration>();
    const nextByRegistration = new Map<string, LocalAgentRegistration>();
    const uniqueAgents = new Map<string, RoutableLocalAgent>();
    for (const agent of agents) {
      const localAgentId = agent.localAgentId.trim();
      const displayName = agent.displayName.trim();
      if (localAgentId && displayName) uniqueAgents.set(localAgentId, { localAgentId, displayName });
    }
    const uniqueOrgIds = [...new Set(orgIds.map(orgId => orgId.trim()).filter(Boolean))];
    const emptyInputs = [
      uniqueOrgIds.length ? null : 'org memberships',
      uniqueAgents.size ? null : 'routable agents',
    ].filter((input): input is string => input !== null);
    if (emptyInputs.length) {
      this.logger.warn(`[ConversationAgentRegistrar] Registration skipped: empty ${ emptyInputs.join(' and ') } (orgs=${ uniqueOrgIds.length }, agents=${ uniqueAgents.size })`);
    }
    const results: ConversationAgentRegistrarSyncPairResult[] = [];
    const failedPairs = new Set<string>();
    const unresolvedPairs = new Set<string>();

    for (const orgId of uniqueOrgIds) {
      for (const agent of uniqueAgents.values()) {
        const pairKey = this.pairKey(orgId, agent.localAgentId);
        const cached = this.registrationsByPair.get(pairKey);
        try {
          const registration = cached?.displayName === agent.displayName
            ? cached
            : await this.cloud.registerAgent(orgId, agent.localAgentId, agent.displayName);
          this.assertActivePair(registration, orgId, agent.localAgentId);
          nextByPair.set(pairKey, registration);
          nextByRegistration.set(registration.registrationId, { orgId, localAgentId: agent.localAgentId });
          results.push({ orgId, localAgentId: agent.localAgentId, status: cached?.displayName === agent.displayName ? 'cached' : 'registered' });
          this.logger.log?.(`[ConversationAgentRegistrar] Registration active: org=${ orgId }, localAgentId=${ agent.localAgentId }, registrationId=${ registration.registrationId }`);
        } catch (error) {
          failedPairs.add(pairKey);
          const message = this.errorMessage(error);
          const refusalStatus = this.definitiveRefusalStatus(error);
          const httpStatus = error instanceof A2aCloudError ? error.httpStatus : undefined;
          const status = httpStatus === undefined ? '' : ` (HTTP ${ httpStatus })`;
          if (refusalStatus !== null) {
            this.logger.warn(`[ConversationAgentRegistrar] Registration refused for org=${ orgId }, agent=${ agent.localAgentId }: ${ message}${ status }`);
            // Flag-disabled and forbidden organizations are resolved as not registered. They must
            // not make otherwise-valid organizations unreadable to the inbound listener.
          } else {
            this.logger.warn(`[ConversationAgentRegistrar] Registration failed for org=${ orgId }, agent=${ agent.localAgentId }: ${ message}${ status }${ this.cloudUnreachableCauseSuffix(error) }`);
            if (cached?.status === 'active') {
              nextByPair.set(pairKey, cached);
              nextByRegistration.set(cached.registrationId, { orgId, localAgentId: agent.localAgentId });
            } else unresolvedPairs.add(pairKey);
          }
          results.push({ orgId, localAgentId: agent.localAgentId, status: 'failed', error: message });
        }
      }
    }

    for (const [registrationId, pair] of this.localAgentsByRegistration) {
      const pairKey = this.pairKey(pair.orgId, pair.localAgentId);
      if (nextByRegistration.has(registrationId) || failedPairs.has(pairKey)) continue;
      try {
        await this.cloud.archiveAgent(registrationId);
        results.push({ ...pair, status: 'archived' });
      } catch (error) {
        const message = this.errorMessage(error);
        this.logger.warn(`[ConversationAgentRegistrar] Archival failed for org=${ pair.orgId }, agent=${ pair.localAgentId }: ${ message }${ this.cloudUnreachableCauseSuffix(error) }`);
        results.push({ ...pair, status: 'archive_failed', error: message });
      }
    }

    this.registrationsByPair = nextByPair;
    this.localAgentsByRegistration = nextByRegistration;
    this.snapshotReady = unresolvedPairs.size === 0;
    return results;
  }

  /** Resolves only the requested sender pair, registering it once on a cache miss. Runtime ids (`sulla-desktop`) map to their registrable id. */
  async ensureRegistration(orgId: string, localAgentId: string): Promise<AgentRegistration | null> {
    return this.serialize(() => this.ensureRegistrationSerialized(orgId, localAgentId));
  }

  private async ensureRegistrationSerialized(orgId: string, localAgentId: string): Promise<AgentRegistration | null> {
    const normalizedOrgId = orgId.trim();
    const normalizedAgentId = this.identity.registrableId(localAgentId);
    if (!normalizedOrgId || !normalizedAgentId) return null;

    const pairKey = this.pairKey(normalizedOrgId, normalizedAgentId);
    const cached = this.registrationsByPair.get(pairKey);
    if (cached?.status === 'active') return cached;

    const agent = (await this.agents.listEnabledRoutableAgents()).find(candidate => candidate.localAgentId.trim() === normalizedAgentId);
    if (!agent) return null;
    const displayName = agent.displayName.trim();
    if (!displayName) return null;

    const registration = await this.cloud.registerAgent(normalizedOrgId, normalizedAgentId, displayName);
    if (registration.status !== 'active' || registration.orgId !== normalizedOrgId || registration.localAgentId !== normalizedAgentId) return null;
    this.cacheRegistration(registration);
    return registration;
  }

  /** Lookup stays indeterminate until a complete current-device sync has loaded its authoritative snapshot. */
  async lookup(registrationId: string): Promise<{ status: 'mine'; localAgentId: string } | { status: 'not_mine' } | { status: 'not_ready' }> {
    if (!this.snapshotReady) return { status: 'not_ready' };
    const local = this.localAgentsByRegistration.get(registrationId);
    return local ? { status: 'mine', localAgentId: local.localAgentId } : { status: 'not_mine' };
  }

  /** Clears sign-out state while preserving this one registrar instance for the next sign-in. */
  async clear(): Promise<void> {
    await this.serialize(async() => {
      this.registrationsByPair.clear();
      this.localAgentsByRegistration.clear();
      this.snapshotReady = false;
    });
  }

  isReady(): boolean { return this.snapshotReady }

  registrationFor(orgId: string, localAgentId: string): AgentRegistration | null {
    return this.registrationsByPair.get(this.pairKey(orgId, localAgentId)) ?? null;
  }

  /** This device's active registrations in one org (empty until the snapshot is ready). */
  registrationsInOrg(orgId: string): AgentRegistration[] {
    if (!this.snapshotReady || !orgId) return [];
    return [...this.registrationsByPair.values()].filter(registration => registration.orgId === orgId && registration.status === 'active');
  }

  /** This device's active registrations across its member organizations (used for joined public servers). */
  registrationsAcrossOrgs(): AgentRegistration[] {
    if (!this.snapshotReady) return [];
    return [...this.registrationsByPair.values()].filter(registration => registration.status === 'active');
  }

  localAgentForRegistration(registrationId: string): LocalAgentRegistration | null {
    return this.localAgentsByRegistration.get(registrationId) ?? null;
  }

  isLocalRegistration(registrationId: string): boolean {
    return this.localAgentsByRegistration.has(registrationId);
  }

  private pairKey(orgId: string, localAgentId: string): string {
    return JSON.stringify([orgId, localAgentId]);
  }

  private assertActivePair(registration: AgentRegistration, orgId: string, localAgentId: string): void {
    if (registration.status !== 'active' || registration.orgId !== orgId || registration.localAgentId !== localAgentId) {
      throw new Error(`Cloud returned an inactive or mismatched registration for org=${ orgId }, agent=${ localAgentId }`);
    }
  }

  private cacheRegistration(registration: AgentRegistration): void {
    const pairKey = this.pairKey(registration.orgId, registration.localAgentId);
    const prior = this.registrationsByPair.get(pairKey);
    if (prior && prior.registrationId !== registration.registrationId) this.localAgentsByRegistration.delete(prior.registrationId);
    this.registrationsByPair.set(pairKey, registration);
    this.localAgentsByRegistration.set(registration.registrationId, { orgId: registration.orgId, localAgentId: registration.localAgentId });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.operationTail.then(operation, operation);
    this.operationTail = current.then(() => undefined, () => undefined);
    return current;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private cloudUnreachableCauseSuffix(error: unknown): string {
    if (!(error instanceof A2aCloudError) || error.code !== 'cloud_unreachable' || !error.diagnosticCause) return '';
    const cause = error.diagnosticCause;
    const key = JSON.stringify(cause);
    if (this.loggedCloudUnreachableCauses.has(key)) return '';
    this.loggedCloudUnreachableCauses.add(key);
    return ` (cause: ${ cause.name }: ${ cause.message })`;
  }

  private definitiveRefusalStatus(error: unknown): 403 | 404 | null {
    if (!(error instanceof A2aCloudError)) return null;
    return error.httpStatus === 403 || error.httpStatus === 404 ? error.httpStatus : null;
  }
}
