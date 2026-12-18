// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import type { ToolOperation } from '../base';
import type { ToolManifest } from '../registry';
const load = () => import('./support_rpc');
const entry = (name:string, description:string, schemaDef:Record<string, any> = {}, operationTypes:ToolOperation[] = ['read']):ToolManifest => ({ name, description, category:'support', schemaDef, operationTypes, sideEffect:operationTypes.every(op => op === 'read') ? 'read' : 'write', placements:['desktop'], relayable:false, loader:load });
export const SUPPORT_TOOL_NAMES = ['support.logs.tail','support.diagnostics.snapshot','support.containers.list','support.containers.restart','support.containers.logs','support.containers.set_memory_limit','support.ai.retry_connection','support.update.set_channel','support.update.check_and_install','support.update.status','support.runtime.exec'] as const;
export const supportToolManifests:ToolManifest[] = [
 entry('support.logs.tail','Read redacted logs from the supported Sulla runtime.',{source:{type:'enum',enum:['app','runtime','containers','ai']},lines:{type:'number',optional:true}}),
 entry('support.diagnostics.snapshot','Read the supported device diagnostic snapshot.'),
 entry('support.containers.list','List Sulla runtime containers.'),
 entry('support.containers.restart','Restart one named Sulla runtime container.',{name:{type:'string'}},['execute']),
 entry('support.containers.logs','Read redacted logs for one Sulla runtime container.',{name:{type:'string'},lines:{type:'number',optional:true}}),
 entry('support.containers.set_memory_limit','Set a safe memory limit on one Sulla runtime container.',{name:{type:'string'},memoryMiB:{type:'number'}},['update','execute']),
 entry('support.ai.retry_connection','Retry one AI provider connection.',{provider:{type:'string'}},['execute']),
 entry('support.update.set_channel','Switch the supported device between signed LTS and Nightly update feeds.',{channel:{type:'enum',enum:['lts','nightly']},pinnedVersion:{type:'string',optional:true,nullable:true}},['update']),
 entry('support.update.check_and_install','Check for and install a signed, notarized update.',{},['execute']),
 entry('support.update.status','Read the supported device update status.'),
 entry('support.runtime.exec','Run an audited command inside the supported device Sulla runtime VM (never the host Mac).',{command:{type:'string'},cwd:{type:'string',optional:true},timeoutSec:{type:'number',optional:true}},['execute']),
 {
  name:            'support_send_feedback',
  description:     'Send product feedback (bug, idea, praise, or other) to Sulla support with optional local file attachments. Diagnostic logs are never attached unless attachLogs is explicitly set to true.',
  category:        'support',
  schemaDef:       {
    message:         { type: 'string', description: 'Feedback message to send to Sulla support (1-10,000 characters).' },
    category:        { type: 'enum', enum: ['bug', 'idea', 'praise', 'other'], optional: true, description: 'Feedback category: bug, idea, praise, or other.' },
    source:          { type: 'enum', enum: ['cli', 'agent'], optional: true, description: 'Submission origin (defaults to cli).' },
    attachmentPaths: { type: 'array', items: { type: 'string' }, optional: true, description: 'Optional local file paths to attach (up to 10 existing files, max 25 MB each).' },
    attachLogs:      { type: 'boolean', optional: true, default: false, description: 'Attach redacted Sulla diagnostic logs. Defaults to false; logs are never attached silently.' },
  },
  operationTypes:  ['create'],
  sideEffect:      'write',
  placements:      ['desktop'],
  relayable:       false,
  executionTarget: 'desktop-local',
  loader:          () => import('./support_send_feedback'),
 },
 {
  name:            'support_submit_testimonial',
  description:     'Submit a Sulla Desktop user testimonial to Sulla Cloud. Requires an active Sulla Cloud sign-in.',
  category:        'support',
  schemaDef:       {
    quote:          { type: 'string', description: 'Testimonial quote (10-4,000 characters).' },
    rating:         { type: 'number', optional: true, description: 'Optional star rating (integer 1-5).' },
    displayName:    { type: 'string', optional: true, description: 'Optional display name to show alongside the quote (max 120 characters).' },
    roleOrCompany:  { type: 'string', optional: true, description: 'Optional role or company name (max 160 characters).' },
    allowPublicUse: { type: 'boolean', optional: true, default: true, description: 'Whether Sulla may publish this testimonial publicly (default: true).' },
    source:         { type: 'enum', enum: ['cli', 'agent'], optional: true, description: 'Submission origin (defaults to cli).' },
    appVersion:     { type: 'string', optional: true, description: 'Optional Sulla Desktop version override.' },
  },
  operationTypes:  ['create'],
  sideEffect:      'write',
  placements:      ['desktop'],
  relayable:       false,
  executionTarget: 'desktop-local',
  loader:          () => import('./support_submit_testimonial'),
 },
 {
  name:            'support_send_referral',
  description:     'Send a Sulla Desktop referral invitation email to one recipient via Sulla Cloud. Irreversible external email; requires Sulla Cloud sign-in.',
  category:        'support',
  schemaDef:       {
    recipientName:  { type: 'string', description: 'Recipient name (1-120 characters).' },
    recipientEmail: { type: 'string', description: 'Recipient email address.' },
    note:           { type: 'string', optional: true, description: 'Optional personal note to include in the referral email (max 1,000 characters).' },
    referrerName:   { type: 'string', optional: true, description: 'Optional referrer display name override (max 120 characters).' },
    source:         { type: 'enum', enum: ['cli', 'agent'], optional: true, description: 'Submission origin (defaults to cli).' },
  },
  operationTypes:  ['execute'],
  sideEffect:      'irreversible',
  placements:      ['desktop'],
  relayable:       false,
  executionTarget: 'desktop-local',
  loader:          () => import('./support_send_referral'),
 },
];
