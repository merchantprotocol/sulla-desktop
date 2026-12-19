// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

const KINDS_DESC = 'Artifact kind. One of: package (a use case — one bundled download containing everything needed for a job), workflow, agent, skill, function, integration, recipe, files (a Sulla Files folder or Files App bundle).';

export const marketplaceToolManifests: ToolManifest[] = [
  {
    name:        'search',
    description: 'Search the whole Sulla Marketplace catalog. Filter by free text, one kind (including package and files), multiple kinds, and category. Shows version, author, download count, and whether each listing is already installed or has an update. Works without signing in.',
    category:    'marketplace',
    schemaDef:   {
      query:    { type: 'string', optional: true, description: 'Free-text search across artifact name + description + tags.' },
      kind:     { type: 'string', optional: true, description: KINDS_DESC + ' Omit to search all kinds.' },
      kinds:    { type: 'array', optional: true, description: 'Multiple artifact kinds to include. Omit both kind and kinds to search the whole catalog.' },
      category: { type: 'string', optional: true, description: 'Tag/category filter (e.g. "crm", "productivity", "analytics").' },
      limit:    { type: 'number', optional: true, description: 'Max results to return (default 25).' },
    },
    operationTypes: ['read'],
    loader:         () => import('./search'),
  },
  {
    name:        'info',
    description: 'Full details for one marketplace listing by kind + slug: template id, version, author, category, tags, downloads, manifest metadata and kind summary (including filesSummary for Files & Files Apps), and local install status.',
    category:    'marketplace',
    schemaDef:   {
      kind: { type: 'string', description: KINDS_DESC },
      slug: { type: 'string', description: 'Artifact slug (the unique identifier within its kind).' },
    },
    operationTypes: ['read'],
    loader:         () => import('./info'),
  },
  {
    name:        'download',
    description: 'Install a marketplace listing using the same verified installer as the Marketplace tab. Packages install all embedded items (including Files bundles) in a coordinated two-phase transaction; standalone Files bundles require valid Ed25519 signatures and install into Dashboards/, Templates/, or Documents/ while preserving seedOnly files and requiring human approval before any Files App runs.',
    category:    'marketplace',
    schemaDef:   {
      kind:      { type: 'string', description: KINDS_DESC },
      slug:      { type: 'string', description: 'Artifact slug.' },
      overwrite: { type: 'boolean', optional: true, description: 'Replace locally modified non-seed files/artifacts when true (default false). seedOnly files in Files bundles are never overwritten even when overwrite:true.' },
      expected_versions: { type: 'object', optional: true, description: 'Optional relative filename to version ID map. Marketplace installs read existing Files versions automatically and retry once if a version changes.' },
    },
    operationTypes: ['create'],
    loader:         () => import('./download'),
  },
  {
    name:        'uninstall',
    description: 'Uninstall an installed marketplace package or standalone Files bundle. By default (removeData: false) preserves seedOnly data files, locally modified files, and untracked user files; set removeData: true to also soft-delete tracked seedOnly data files to Sulla Files Trash. Always revokes any Files App trust grant.',
    category:    'marketplace',
    schemaDef:   {
      kind:       { type: 'string', description: 'Artifact kind to uninstall: package or files.' },
      slug:       { type: 'string', description: 'Artifact slug.' },
      removeData: { type: 'boolean', optional: true, description: 'When true, also soft-delete tracked seedOnly files to Sulla Files Trash (and remove recipe data volumes for packages). Default false.' },
    },
    operationTypes: ['delete'],
    loader:         () => import('./uninstall'),
  },
  {
    name:        'scaffold',
    description: 'Generate a new artifact skeleton locally with kind-appropriate starter files (manifest + handler / soul / compose / Files App _sulla-app.yaml). Pure local generation — does not touch the marketplace.',
    category:    'marketplace',
    schemaDef:   {
      kind:        { type: 'string', description: KINDS_DESC },
      slug:        { type: 'string', description: 'Artifact slug. Must be kebab-case.' },
      name:        { type: 'string', optional: true, description: 'Display name. Defaults to the slug.' },
      description: { type: 'string', optional: true, description: 'One-line description for the manifest.' },
      runtime:     { type: 'string', optional: true, description: 'Function-only: python | node | shell. Default python.' },
      memory_pack: { type: 'boolean', optional: true, description: 'Skill-only: scaffold SKILL.md plus a minimal valid memory/ pack.' },
    },
    operationTypes: ['create'],
    loader:         () => import('./scaffold'),
  },
  {
    name:        'validate',
    description: 'Validate a locally-installed artifact against its kind-specific schema. Catches missing required fields, broken entrypoints, slug mismatches, and (for recipes) missing docker-compose.yml. For full workflow validation, also run sulla meta/validate_sulla_workflow.',
    category:    'marketplace',
    schemaDef:   {
      kind: { type: 'string', description: KINDS_DESC },
      slug: { type: 'string', description: 'Artifact slug.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./validate'),
  },
  {
    name:        'publish',
    description: 'Submit a local artifact to the Sulla Marketplace using the Library publish pipeline. Agents are exported from the database; Files bundles are exported from Sulla Files; secrets and junk (.env, .git, node_modules, keys) are never uploaded. The listing is pending until an admin approves it. Requires a Sulla Cloud session (sign in from the app).',
    category:    'marketplace',
    schemaDef:   {
      kind:    { type: 'string', description: KINDS_DESC },
      slug:    { type: 'string', description: 'Artifact slug.' },
      version: { type: 'string', optional: true, description: 'Version tag for this publish (e.g. "1.0.0"). If omitted, the manifest version is used.' },
    },
    operationTypes: ['create', 'update'],
    loader:         () => import('./publish'),
  },
  {
    name:        'unpublish',
    description: 'Take down your own marketplace submission for kind + slug: approved listings are withdrawn (kept in your submissions as rejected), pending ones are deleted. Refuses without {"confirm":true}. Does NOT touch your local copy. Requires a Sulla Cloud session.',
    category:    'marketplace',
    schemaDef:   {
      kind:    { type: 'string', description: KINDS_DESC },
      slug:    { type: 'string', description: 'Artifact slug.' },
      confirm: { type: 'boolean', description: 'Must be true to actually unpublish — guards against accidents.' },
    },
    operationTypes: ['delete'],
    loader:         () => import('./unpublish'),
  },
  {
    name:        'list_local',
    description: 'List locally installed artifacts from Postgres (including installed Files bundles and packages). Filterable by kind.',
    category:    'marketplace',
    schemaDef:   {
      kind: { type: 'string', optional: true, description: KINDS_DESC + ' Omit to list all kinds.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./list_local'),
  },
  {
    name:        'list_published',
    description: 'List everything you have submitted to the marketplace with its review status (pending / live / rejected), download count, and reviewer notes. Requires a Sulla Cloud session.',
    category:    'marketplace',
    schemaDef:   {},
    operationTypes: ['read'],
    loader:         () => import('./list_published'),
  },
  {
    name:        'update',
    description: 'Update an installed marketplace artifact (including Files bundles and packages) to the latest version in place with rollback on failure. Preserves seedOnly files and refuses to overwrite locally edited non-seed files unless overwrite:true.',
    category:    'marketplace',
    schemaDef:   {
      kind:      { type: 'string', description: KINDS_DESC },
      slug:      { type: 'string', description: 'Artifact slug.' },
      overwrite: { type: 'boolean', optional: true, description: 'Replace locally modified non-seed files when true (default false). seedOnly files are never overwritten.' },
    },
    operationTypes: ['update'],
    loader:         () => import('./update'),
  },
  {
    name:        'diff',
    description: 'Show files only in the marketplace, only local, or differing between your installed copy and the latest marketplace version (including Files bundles in Sulla Files). Read-only.',
    category:    'marketplace',
    schemaDef:   {
      kind: { type: 'string', description: KINDS_DESC },
      slug: { type: 'string', description: 'Artifact slug.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./diff'),
  },
];
