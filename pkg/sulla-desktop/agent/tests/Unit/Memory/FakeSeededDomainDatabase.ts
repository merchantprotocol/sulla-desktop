// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic in-memory stand-in for the multi-domain observation tables, answering only the statements
// SeededDomainObservationRepository issues. Test helper; holds no real data.

interface Observation { observation_id: string; domain: string; status: 'active' | 'archived'; archived_by: string | null; current_revision_id: string }
interface Revision {
  revision_id: string; observation_id: string; revision_number: number; content: string; content_hash: string;
  source_thread_id: string; source_agent_id: string; is_current: boolean;
}
interface QueryResult<Row> { rows: Row[]; rowCount: number }

export class FakeSeededDomainDatabase {
  readonly observations: Observation[] = [];
  readonly revisions: Revision[] = [];
  /** Statements that changed stored rows (inserts/updates), in order. */
  readonly writes: string[] = [];
  /** Every statement text, to prove nothing touched the retired v7 tables. */
  readonly statements: string[] = [];

  async transaction<Result>(operation: (client: { query: <Row>(sql: string, params?: unknown[]) => Promise<QueryResult<Row>> }) => Promise<Result>): Promise<Result> {
    return operation({ query: <Row>(sql: string, params: unknown[] = []) => this.query<Row>(sql, params) });
  }

  /** Archive an observation as someone other than the installer (a user or a domain writer). */
  archiveBy(sourceThreadId: string, archivedBy: string): void {
    const revision = this.revisions.find(row => row.source_thread_id === sourceThreadId)!;
    const observation = this.observations.find(row => row.observation_id === revision.observation_id)!;
    observation.status = 'archived';
    observation.archived_by = archivedBy;
  }

  activeCount(): number {
    return this.observations.filter(row => row.status === 'active').length;
  }

  private async query<Row>(sql: string, params: unknown[]): Promise<QueryResult<Row>> {
    this.statements.push(sql);
    const done = (rows: unknown[] = []): QueryResult<Row> => ({ rows: rows as Row[], rowCount: rows.length });
    const wrote = (): QueryResult<Row> => {
      this.writes.push(sql.trim().split('\n')[0]);
      return done();
    };

    if (sql.includes('pg_advisory_xact_lock')) return done();

    if (sql.includes('FROM multi_domain_observation_revisions r')) {
      const [seeded, legacy, writtenBy] = params.map(String);
      const rows = this.revisions
        .filter(row => row.source_thread_id.startsWith(seeded) || (row.source_thread_id.startsWith(legacy) && row.source_agent_id === writtenBy))
        .map((row) => {
          const observation = this.observations.find(candidate => candidate.observation_id === row.observation_id)!;
          const max = Math.max(...this.revisions.filter(other => other.observation_id === row.observation_id).map(other => other.revision_number));
          return {
            source_thread_id: row.source_thread_id, observation_id: row.observation_id, revision_id: row.revision_id,
            revision_number: row.revision_number, content_hash: row.content_hash, domain: observation.domain,
            status: observation.status, archived_by: observation.archived_by, current_revision_id: observation.current_revision_id,
            max_revision: max,
          };
        });
      return done(rows);
    }

    if (sql.includes('INSERT INTO multi_domain_observations')) {
      const [observationId, domain, revisionId] = params.map(String);
      this.observations.push({ observation_id: observationId, domain, status: 'active', archived_by: null, current_revision_id: revisionId });
      return wrote();
    }

    if (sql.includes('INSERT INTO multi_domain_observation_revisions')) {
      this.revisions.push({
        revision_id: String(params[0]), observation_id: String(params[1]), revision_number: Number(params[3]),
        content: String(params[4]), content_hash: String(params[5]), source_thread_id: String(params[8]),
        source_agent_id: String(params[10]), is_current: true,
      });
      return wrote();
    }

    if (sql.includes('SET is_current = FALSE')) {
      const revision = this.revisions.find(row => row.revision_id === params[0]);
      if (revision) revision.is_current = false;
      return wrote();
    }

    if (sql.includes('SET superseded_by_revision_id')) return wrote();

    if (sql.includes('SET current_revision_id')) {
      const observation = this.observations.find(row => row.observation_id === params[0])!;
      observation.current_revision_id = String(params[1]);
      return wrote();
    }

    if (sql.includes("SET status = 'active'")) {
      const observation = this.observations.find(row => row.observation_id === params[0] && row.status === 'archived');
      if (observation) {
        observation.status = 'active';
        observation.archived_by = null;
      }
      return wrote();
    }

    if (sql.includes("SET status = 'archived'")) {
      const observation = this.observations.find(row => row.observation_id === params[0] && row.status === 'active');
      if (observation) {
        observation.status = 'archived';
        observation.archived_by = String(params[1]);
      }
      return wrote();
    }

    throw new Error(`FakeSeededDomainDatabase: unexpected statement: ${ sql.trim().slice(0, 80) }`);
  }
}
