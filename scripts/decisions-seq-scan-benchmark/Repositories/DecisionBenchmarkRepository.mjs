// SPDX-License-Identifier: GPL-2.0-or-later
/** Owns every SQL statement and PostgreSQL client call used by the benchmark harness. */
export class DecisionBenchmarkRepository {
  constructor(client) {
    this.client = client;
  }

  async identity() {
    const result = await this.client.query('SELECT current_database() AS database, current_user AS username');
    return result.rows[0];
  }

  async createDecisionTable() {
    await this.client.query(`CREATE TABLE public.human_decisions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL,
      record JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await this.client.query('CREATE INDEX human_decisions_status ON public.human_decisions(status, updated_at)');
    await this.client.query('CREATE INDEX human_decisions_session ON public.human_decisions(session_id)');
  }

  async seedDecisionTable({ rows, seed, openRows }) {
    await this.client.query(`WITH generated AS (
        SELECT n,
          'decision-' || lpad(n::text, 8, '0') AS id,
          CASE WHEN n <= $3 THEN CASE WHEN n % 2 = 0 THEN 'pending' ELSE 'deferred' END
            WHEN n % 5 = 0 THEN 'approved'
            WHEN n % 5 = 1 THEN 'denied'
            WHEN n % 5 = 2 THEN 'expired'
            ELSE 'answered' END AS status,
          'synthetic-agent-' || lpad((((n - 1) % 50) + 1)::text, 2, '0') AS conversation_id
        FROM generate_series(1, $1::integer) AS n
      )
      INSERT INTO public.human_decisions (id, session_id, status, record, updated_at)
      SELECT id, conversation_id, status,
        jsonb_build_object(
          'id', id, 'kind', 'question', 'status', status,
          'attention', CASE WHEN status IN ('pending', 'deferred') THEN 'active' ELSE 'answered' END,
          'conversationId', conversation_id, 'channel', 'synthetic',
          'createdAt', $2::bigint * 1000 + n::bigint,
          'expiresAt', $2::bigint * 1000 + n::bigint + 1800000,
          'title', 'Synthetic decision ' || n::text,
          'questions', jsonb_build_array(jsonb_build_object('question', 'Synthetic prompt', 'header', 'Synthetic')),
          'payload', jsonb_build_object('synthetic', true, 'seed', $2::integer)
        ),
        TIMESTAMPTZ '2026-01-01 00:00:00+00' + (((n::bigint * 104729 + $2::bigint) % 1000000000) * INTERVAL '1 millisecond')
      FROM generated`, [rows, seed, openRows]);
  }

  async analyzeDecisionTable() {
    await this.client.query('ANALYZE public.human_decisions');
  }

  async fingerprintDecisionTable() {
    const result = await this.client.query(`SELECT count(*)::bigint::text AS rows,
      md5(string_agg(id || ':' || md5(record::text), ',' ORDER BY id)) AS sha
      FROM public.human_decisions`);
    return { rows: Number(result.rows[0].rows), md5: result.rows[0].sha };
  }

  async snapshotStats() {
    await this.client.query('SELECT pg_stat_clear_snapshot()');
    const database = await this.client.query(`SELECT tup_returned::text, tup_fetched::text,
      blks_hit::text, blks_read::text, xact_commit::text
      FROM pg_stat_database WHERE datname = current_database()`);
    const table = await this.client.query(`SELECT seq_scan::text, seq_tup_read::text, idx_scan::text,
      idx_tup_fetch::text, n_tup_ins::text, n_tup_upd::text, n_tup_del::text
      FROM pg_stat_user_tables WHERE relid = 'public.human_decisions'::regclass`);
    return { database: database.rows[0], table: table.rows[0] };
  }

  async connect() { await this.client.connect(); }
  async end() { await this.client.end(); }

  async warmup(query) {
    await this.client.query('SET default_transaction_read_only = on');
    const result = await this.client.query(query);
    await this.flushStats();
    return result;
  }

  async rankedRead(query) { return this.client.query(query); }

  async flushStats() {
    await this.client.query('SELECT pg_stat_force_next_flush()');
  }
}
