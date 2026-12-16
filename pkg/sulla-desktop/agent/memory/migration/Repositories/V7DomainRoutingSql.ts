// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface V7DomainRoutingOptions {
  /** @1: an item with skill_slug goes to the skills domain. @2: skills are not memories; route by subject. */
  readonly skillItemsToSkillsDomain: boolean;
  /** @2: a scoped preference whose text starts with Jonathon/He/His is about Jonathon himself -> human. */
  readonly jonathonPreferencesToHuman: boolean;
  /** @2: subjects that map to different domains resolve to the domain of the most specific subject kind. */
  readonly resolveMixedByMostSpecific: boolean;
}

/**
 * The version-specific parts of the per-item routing SQL that V7DomainMigrationSql renders into its plan.
 * V1 renders exactly the text migration v7-subject-memory@1 was applied with (do not change it); V2 is the
 * v7-subject-memory@2 re-home rule set (see README.md "Re-home (@2)").
 */
export class V7DomainRoutingSql {
  static readonly V1 = new V7DomainRoutingSql({
    skillItemsToSkillsDomain:   true,
    jonathonPreferencesToHuman: false,
    resolveMixedByMostSpecific: false,
  });

  static readonly V2 = new V7DomainRoutingSql({
    skillItemsToSkillsDomain:   false,
    jonathonPreferencesToHuman: true,
    resolveMixedByMostSpecific: true,
  });

  private static readonly ABOUT_JONATHON = String.raw`r.ptype = 'preference' AND r.text ~* '^\s*(jonathon|he|his)\M'`;

  constructor(readonly options: V7DomainRoutingOptions) {}

  /** The temp subject map table; @2 carries each subject's specificity (1 = most specific). */
  subjectTable(values: (withSpecificity: boolean) => string): string {
    if (!this.options.resolveMixedByMostSpecific) {
      return `CREATE TEMP TABLE v7mig_subject_domain (slug TEXT PRIMARY KEY, domain TEXT NOT NULL) ON COMMIT DROP;
INSERT INTO v7mig_subject_domain (slug, domain) VALUES
${ values(false) };`;
    }
    return `CREATE TEMP TABLE v7mig_subject_domain (slug TEXT PRIMARY KEY, domain TEXT NOT NULL, specificity INT NOT NULL) ON COMMIT DROP;
INSERT INTO v7mig_subject_domain (slug, domain, specificity) VALUES
${ values(true) };`;
  }

  /** Extra columns of the per-subject CTE (after title). */
  subjectColumns(): string {
    return this.options.resolveMixedByMostSpecific
      ? ',\n         m.specificity, min(m.specificity) OVER (PARTITION BY sc.id) AS top_rank'
      : '';
  }

  /** Extra columns of the per-item aggregate (after unknown_list). */
  aggregateColumns(): string {
    return this.options.resolveMixedByMostSpecific
      ? `,
         count(DISTINCT domain) FILTER (WHERE specificity = top_rank) AS top_domain_n,
         (array_agg(domain ORDER BY ord) FILTER (WHERE specificity = top_rank))[1] AS top_domain`
      : '';
  }

  /** Extra aggregate columns carried into the routed row (after a.unknown_list). */
  routedColumns(): string {
    return this.options.resolveMixedByMostSpecific ? ', a.top_domain_n, a.top_domain' : '';
  }

  ownDomainCase(): string {
    const lines = ['CASE'];
    if (this.options.skillItemsToSkillsDomain) lines.push(`         WHEN r.skill_slug IS NOT NULL THEN 'skills'`);
    lines.push(
      `         WHEN r.empty_scope THEN 'agent'`,
      `         WHEN r.slug_list IS NULL THEN`,
      `           CASE WHEN r.ptype = 'preference' THEN 'human'`,
      `                WHEN r.kind = 'policy' THEN 'agent'`,
      String.raw`                WHEN r.kind = 'conclusion' AND r.text ~* '^\s*(jonathon|he|his|him)\M' THEN 'human'`,
      `                ELSE 'agent' END`,
      `         WHEN r.unknown_n > 0 THEN COALESCE(r.first_domain, 'projects')`,
    );
    if (this.options.jonathonPreferencesToHuman) lines.push(`         WHEN ${ V7DomainRoutingSql.ABOUT_JONATHON } THEN 'human'`);
    if (this.options.resolveMixedByMostSpecific) lines.push(`         WHEN r.top_domain_n = 1 THEN r.top_domain`);
    lines.push(`         ELSE r.first_domain`, `       END`);
    return lines.join('\n');
  }

  ambiguityCase(): string {
    const lines = [
      'CASE',
      `         WHEN r.empty_text THEN 'empty-text'`,
      `         WHEN r.cyclic THEN 'supersede-cycle'`,
    ];
    if (this.options.skillItemsToSkillsDomain) lines.push(`         WHEN r.skill_slug IS NOT NULL THEN NULL`);
    lines.push(
      `         WHEN r.empty_scope THEN 'empty-scope'`,
      `         WHEN r.unknown_n > 0 THEN 'unknown-subject: ' || r.unknown_list`,
    );
    if (this.options.jonathonPreferencesToHuman) lines.push(`         WHEN ${ V7DomainRoutingSql.ABOUT_JONATHON } THEN NULL`);
    lines.push(this.options.resolveMixedByMostSpecific
      ? `         WHEN r.domain_n > 1 AND r.top_domain_n > 1 THEN 'mixed-domain-subjects: ' || r.slug_list`
      : `         WHEN r.domain_n > 1 THEN 'mixed-domain-subjects: ' || r.slug_list`);
    lines.push(`       END`);
    return lines.join('\n');
  }

  /** The "Skill <slug> (<noun>): " content prefix exists only while skill items live in the skills domain. */
  contentPrefixSkillBranch(): string {
    return this.options.skillItemsToSkillsDomain
      ? `\n           WHEN o.skill_slug IS NOT NULL THEN 'Skill ' || o.skill_slug || ' (' || o.noun || '): '`
      : '';
  }
}
