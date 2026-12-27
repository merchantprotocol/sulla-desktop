// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { FieldSchema } from '../ToolTypes';
import type { ToolManifest } from '../registry';

const DOMAINS: string[] = ['agent', 'business', 'environment', 'human', 'observation', 'projects', 'skills', 'world'];

const domainsField: FieldSchema = {
  type:        'array',
  items:       { type: 'string', enum: DOMAINS },
  description: 'One or more of: agent, business, environment, human, observation, projects, skills, world.',
};

const provenanceFields: Record<string, FieldSchema> = {
  source_thread_id:       { type: 'string', description: 'Thread id of the conversation the material came from.' },
  source_conversation_id: { type: 'string', description: 'conversation_history id whose conversation_messages were reviewed.' },
  source_agent_id:        { type: 'string', optional: true, description: 'Agent of that conversation, if known.' },
  source_channel_id:      { type: 'string', optional: true, description: 'Channel of that conversation, if known.' },
  from_seq:               { type: 'number', description: 'First conversation_messages.seq of the supporting material.' },
  to_seq:                 { type: 'number', description: 'Last conversation_messages.seq of the supporting material (>= from_seq).' },
  evidence:               { type: 'string', description: 'Short quote or paraphrase of the material that supports it (max 4000 chars).' },
};

const optionalProvenanceFields: Record<string, FieldSchema> = {
  source_thread_id:       { type: 'string', optional: true, description: 'Optional; all-or-none with transcript provenance: thread id of the conversation the material came from.' },
  source_conversation_id: { type: 'string', optional: true, description: 'Optional; all-or-none with transcript provenance: conversation_history id whose conversation_messages were reviewed.' },
  source_agent_id:        { type: 'string', optional: true, description: 'Optional extra (only when full transcript provenance is provided): agent of that conversation, if known.' },
  source_channel_id:      { type: 'string', optional: true, description: 'Optional extra (only when full transcript provenance is provided): channel of that conversation, if known.' },
  from_seq:               { type: 'number', optional: true, description: 'Optional; all-or-none with transcript provenance: first conversation_messages.seq of the supporting material.' },
  to_seq:                 { type: 'number', optional: true, description: 'Optional; all-or-none with transcript provenance: last conversation_messages.seq of the supporting material (>= from_seq).' },
  evidence:               { type: 'string', optional: true, description: 'Optional; all-or-none with transcript provenance: short quote or paraphrase of the material that supports it (max 4000 chars).' },
};

const levelField: FieldSchema = { type: 'string', enum: ['fact', 'inference'], description: 'fact = stated or shown in the material; inference = concluded from it.' };
const basisField: FieldSchema = { type: 'string', optional: true, description: 'Why it is a fact or how it was inferred (max 1000 chars).' };

/** Eight-domain memory (agent, business, environment, human, observation, projects, skills, world). */
export const domainMemoryToolManifests: ToolManifest[] = [
  {
    name:        'search_domain_memory',
    category:    'memory',
    description: 'Search domain memory in one or several domains. Every word must appear in the sentence, or pass an exact observation/revision id. Returns current revisions of active observations unless include_history/include_archived is set. Read-only.',
    schemaDef:   {
      domains:          domainsField,
      query:            { type: 'string', description: 'Words to find, or an exact observation_id/revision_id.' },
      limit:            { type: 'number', optional: true, description: 'Max results, 1-100. Default 20.' },
      include_history:  { type: 'boolean', optional: true, description: 'Also return superseded revisions. Default false.' },
      include_archived: { type: 'boolean', optional: true, description: 'Also return archived observations. Default false.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./search_domain_memory'),
  },
  {
    name:        'list_domain_memory',
    category:    'memory',
    description: 'List current domain-memory sentences in one or several domains, newest-updated first. Read-only.',
    schemaDef:   {
      domains:                domainsField,
      limit:                  { type: 'number', optional: true, description: 'Max results, 1-100. Default 20.' },
      offset:                 { type: 'number', optional: true, description: 'Rows to skip for paging. Default 0.' },
      level:                  { type: 'string', optional: true, enum: ['fact', 'inference'], description: 'Only facts or only inferences.' },
      source_conversation_id: { type: 'string', optional: true, description: 'Only sentences learned from this conversation.' },
      include_archived:       { type: 'boolean', optional: true, description: 'Also list archived observations. Default false.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./list_domain_memory'),
  },
  {
    name:        'add_domain_memory',
    category:    'memory',
    description: 'Add one standalone sentence to a domain memory with its level (fact or inference) and optional transcript provenance (all-or-none: source_thread_id, source_conversation_id, from_seq, to_seq, evidence). Provenance-less duplicates are deduped by domain and sentence (outcome "duplicate", or "archived_duplicate" if archived); with provenance, retrying the same sentence from the same range returns "duplicate". Search first; to strengthen an existing sentence use merge_domain_memory_evidence, to correct it use supersede_domain_memory.',
    schemaDef:   {
      domain:  { type: 'string', enum: DOMAINS, description: 'The memory domain.' },
      content: { type: 'string', description: 'Exactly one complete sentence on one line (max 2000 chars).' },
      level:   levelField,
      basis:   basisField,
      ...optionalProvenanceFields,
    },
    operationTypes: ['create'],
    loader:         () => import('./add_domain_memory'),
  },
  {
    name:        'merge_domain_memory_evidence',
    category:    'memory',
    description: 'Attach new supporting provenance to an existing active domain-memory observation without changing its sentence. Merging the same conversation range twice is a no-op (outcome "duplicate").',
    schemaDef:   {
      observation_id: { type: 'string', description: 'observation_id from search_domain_memory or list_domain_memory.' },
      level:          levelField,
      basis:          basisField,
      ...provenanceFields,
    },
    operationTypes: ['update'],
    loader:         () => import('./merge_domain_memory_evidence'),
  },
  {
    name:        'supersede_domain_memory',
    category:    'memory',
    description: 'Correct a domain-memory observation: writes a new current revision and keeps the old one as history. Transcript provenance is optional (all-or-none). revision_id must be the current revision you read (compare-and-set); if it changed, search again. Retrying the same correction returns outcome "duplicate".',
    schemaDef:   {
      observation_id: { type: 'string', description: 'observation_id to correct.' },
      revision_id:    { type: 'string', description: 'The current revision_id you are replacing.' },
      content:        { type: 'string', description: 'The corrected sentence: exactly one complete sentence (max 2000 chars).' },
      level:          levelField,
      basis:          basisField,
      reason:         { type: 'string', description: 'Why the old sentence is being replaced.' },
      ...optionalProvenanceFields,
    },
    operationTypes: ['update'],
    loader:         () => import('./supersede_domain_memory'),
  },
  {
    name:        'archive_domain_memory',
    category:    'memory',
    description: 'Soft-archive a domain-memory observation that is no longer true or useful. It leaves default search and list; nothing is deleted and every revision stays. Archiving twice is a no-op.',
    schemaDef:   {
      observation_id: { type: 'string', description: 'observation_id to archive.' },
      reason:         { type: 'string', description: 'Why it is archived; stored on the observation.' },
    },
    operationTypes: ['update'],
    loader:         () => import('./archive_domain_memory'),
  },
];
