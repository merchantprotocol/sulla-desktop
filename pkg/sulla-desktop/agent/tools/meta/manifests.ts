// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

export const metaToolManifests: ToolManifest[] = [
  {
    name:        'upsert_conversation_keywords',
    description: 'Observer-only database writer for salient terms from the completed conversation turn. Canonicalizes and upserts terms by (term, thread_id), bumping hit_count and last_seen on repeats.',
    category:    'observation',
    schemaDef:   {
      terms:                    { type: 'array', description: 'Salient terms only (not stopwords, prose, or secrets); maximum 100.', items: { type: 'string' } },
      thread_id:                { type: 'string', description: 'Parent conversation thread id.' },
      conversation_history_id:  { type: 'string', optional: true, nullable: true, description: 'Parent conversation_history row id, when known.' },
      channel_id:               { type: 'string', optional: true, nullable: true, description: 'Parent channel id, when known.' },
      agent_id:                 { type: 'string', optional: true, nullable: true, description: 'Parent agent id, when known.' },
      source:                   { type: 'enum', optional: true, default: 'subconscious', enum: ['primary', 'subconscious', 'worker'], description: 'Writer source; use subconscious here.' },
    },
    operationTypes: ['create', 'update'],
    loader:         () => import('./upsert_conversation_keywords'),
  },
  {
    name:        'search_conversation_keywords',
    description: 'Read-only search for the Conversation Reader over the conversation_keywords index. Pass term (or query) for exact canonical-term match, falling back to pg_trgm fuzzy match, falling back to ILIKE over conversation_history title/summary/last_summary; or pass thread_id to list every indexed keyword for that thread. Deliberately includes conversations hidden from the primary UI (subconscious/worker channels) — that is the point of this tool.',
    category:    'observation',
    schemaDef:   {
      term:      { type: 'string', optional: true, description: 'Term to search for (exact -> fuzzy -> title/summary fallback). Provide this or thread_id.' },
      query:     { type: 'string', optional: true, description: 'Alias for term.' },
      thread_id: { type: 'string', optional: true, description: 'List every indexed keyword for this thread id instead of searching by term.' },
      limit:     { type: 'number', optional: true, description: 'Max results to return (default 20).' },
    },
    operationTypes: ['read'],
    loader:         () => import('./search_conversation_keywords'),
  },
  {
    name:        'search_conversation_logs',
    description: 'Read-only search over stored conversation history (the Postgres agent transcript plus chat messages) for the Conversation Reader. Pass thread_id to read that conversation\'s newest events; omit it to list threads with activity in a recency window (since / days). Add keyword to return the stored events whose content matches, in full. Set diagnostic_mode to chat_stall_trace to return only validated, payload-free Trace episode metadata from the stored chat stall trace events. Works the same whether training logs are on or off.',
    category:    'observation',
    schemaDef:   {
      diagnostic_mode: { type: 'enum', optional: true, enum: ['chat_stall_trace'], description: 'Safe structured diagnostic mode. chat_stall_trace reads only validated trace metadata from the stored trace events; keyword searches only the projected safe fields.' },
      thread_id: { type: 'string', optional: true, description: 'Conversation/thread id to read or search. Provide this or rely on the recency window below.' },
      keyword:   { type: 'string', optional: true, description: 'Case-insensitive substring filter. In chat_stall_trace mode, matches only projected safe fields; a supplied raw run/call ID is hashed before matching.' },
      since:     { type: 'string', optional: true, description: 'ISO 8601 timestamp lower bound for the recency window (ignored when thread_id is set).' },
      days:      { type: 'number', optional: true, description: 'Recency window in days from now, used when since is omitted (ignored when thread_id is set).' },
      limit:     { type: 'number', optional: true, description: 'Optional result limit; omit to return every match up to the stored-history row cap (threads, matching events, or trace events).' },
    },
    operationTypes: ['read'],
    loader:         () => import('./search_conversation_logs'),
  },
  {
    name:        'exec',
    description: 'Run a shell command in the caller\'s own execution environment; worker-agent exec stays in its own container by default. Set target:"vm" only when the task truly needs the Sulla runtime VM (for example, Jonathon asks for a VM task), never for code work such as clones, worktrees, dependency installs or builds; unbound calls keep their existing guest-shell behavior. Use cataloged sulla commands as usual.',
    category:    'meta',
    schemaDef:   {
      command: { type: 'string', optional: true, description: 'The exact shell command to run in the caller\'s environment' },
      cmd:     { type: 'string', optional: true, description: 'Alias for command' },
      cwd:     { type: 'string', optional: true, description: 'Working directory in the caller\'s environment to run the command in' },
      timeout: { type: 'number', optional: true, description: 'Timeout in milliseconds (default 120000). Use higher values for long-running installs.' },
      stdin:   { type: 'string', optional: true, description: 'Optional stdin data to pipe into the command' },
      target:  { type: 'enum', enum: ['vm'], optional: true, description: 'Run explicitly in the Sulla runtime VM; default worker-agent exec stays in its own container' },
    },
    operationTypes: ['execute'],
    loader:         () => import('./exec'),
  },
  {
    name:        'backfill_agent_transcripts',
    description: 'Import JSONL agent transcripts from the last N days into Postgres. Safe to re-run; processes one file at a time and returns aggregate counts only.',
    category:    'meta',
    schemaDef:   {
      days: { type: 'number', optional: true, default: 30, description: 'Transcript file modification window in days (default 30).' },
    },
    operationTypes: ['execute'],
    loader: () => import('./backfill_agent_transcripts'),
  },
  {
    name:        'exechost',
    description: 'LAST RESORT host shell — runs a command on the HOST macOS machine, NOT the Sulla VM. Default to regular exec (VM sandbox) for everyday work; home files are already mounted into the VM. Use exechost ONLY when the parent host MUST be used (host-only binaries/GUI apps, host Docker Desktop, tools unavailable in the VM, or explicit user request). Uses the user\'s login shell (/bin/zsh or /bin/bash) so PATH includes Homebrew/nvm/rbenv. Silent output, no Terminal window. Requires "Allow access to the host machine" in Preferences → Application → Administrative Access. Prefer this over AppleScript→Terminal when host execution is truly required.',
    category:    'meta',
    schemaDef:   {
      command: { type: 'string', optional: true, description: 'The exact shell command to run on the host' },
      cmd:     { type: 'string', optional: true, description: 'Alias for command' },
      cwd:     { type: 'string', optional: true, description: 'Working directory on the host to run the command in (absolute path)' },
      timeout: { type: 'number', optional: true, description: 'Timeout in milliseconds (default 60000). Values under 1000 are treated as seconds.' },
      stdin:   { type: 'string', optional: true, description: 'Optional stdin data to pipe into the command' },
      foreground: { type: 'boolean', optional: true, description: 'Default false: `open` commands get -g so apps launch in the background without stealing the user\'s focus/Space. Set true only when the app must come to the front.' },
    },
    operationTypes: ['execute'],
    loader:         () => import('./exechost'),
  },
  {
    name:        'ask_user_question',
    description: 'Save persistent question cards in the asker’s thread or, for a delegated agent, its direct parent’s thread, and in Decide. Any ancestor in the delegation chain or the human may answer any question. Replies identify who answered. Returns a receipt immediately without parking the asker; continue independent work or end naturally, and do decision-dependent work only after the answer arrives as ordinary later input. When the human answers an open plain question in chat instead of clicking the card, pass resolveAnsweredInChat ({ decisionId, answerSummary }) to keep the inline card and Decide in sync (never for approvals or task: true cards).',
    category:    'meta',
    schemaDef:   {
      questions: {
        type:        'array',
        optional:    true,
        description: '1–4 questions to ask. Each renders as its own card with selectable options. Mutually exclusive with resolveAnsweredInChat.',
        items:       {
          type:       'object',
          properties: {
            question:    { type: 'string', description: 'The full question text shown to the user.' },
            header:      { type: 'string', description: 'Short label/chip shown above the question (≤ ~12 chars), e.g. "Auth method".' },
            multiSelect: { type: 'boolean', description: 'Set true to let the user pick multiple options. Default false (single choice).' },
            task:        { type: 'boolean', description: 'Set true when you need the user to DO something you cannot (run a command on their Mac, set a secret, sign in, approve something outside Sulla). Renders a task card with a Done button; options default to Done.' },
            command:     { type: 'string', description: 'For a task: the exact shell command for the user to run, shown with a Copy button. Never include secret values.' },
            freeText:    { type: 'boolean', optional: true, description: 'Set true for an open-text question the user answers in their own words. Options become optional suggestions.' },
            options:     {
              type:        'array',
              description: '2–4 distinct options the user can choose from.',
              items:       {
                type:       'object',
                properties: {
                  label:       { type: 'string', description: 'The option text the user selects.' },
                  description: { type: 'string', description: 'Optional one-line explanation of what this option means or implies.' },
                },
              },
            },
          },
        },
      },
      resolveAnsweredInChat: {
        type:        'object',
        optional:    true,
        description: 'Mark an open plain question card in this conversation as answered in chat after the human replied directly in chat instead of clicking the card. Mutually exclusive with questions. Never applies to approvals, publish requests, or task: true cards.',
        properties:  {
          decisionId:    { type: 'string', description: 'The decision id of the open plain question card that the human already answered in chat.' },
          answerSummary: { type: 'string', optional: true, description: 'Short plain-text summary of what the human answered in chat (capped at 1000 characters).' },
          answers:       {
            type:        'array',
            optional:    true,
            description: 'Structured per-question answers for multi-question cards.',
            items:       {
              type:       'object',
              properties: {
                question: { type: 'string' },
                selected: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      timeoutMs: { type: 'number', optional: true, description: 'Timeout in ms (min 5000, max 1800000, default 300000 = 5 min). On timeout resolves with no selection.' },
    },
    operationTypes: ['read'],
    // Returns a durable receipt; keep a generous limit for the decision-service and routing path.
    deadlineMs:     305_000,
    loader:         () => import('./ask_user_question'),
  },
  {
    name:        'file_search',
    description: 'Fast full-text keyword search (BM25-ranked) across any directory PLUS the bundled memory seed (agent + tool reference) by default. Faster than find or grep for multi-word queries — use this as your default search tool. Matches file contents and filenames. Small directories are live-scanned (always fresh); large ones use an incremental on-disk index built automatically, with coverage reported when partial. Pass includeSullaKnowledge:false to skip the bundled memory seed second pass.',
    category:    'meta',
    schemaDef:   {
      query:            { type: 'string', description: 'Search query — keywords, concepts, or questions to match against file contents and names.' },
      dirPath:          { type: 'string', optional: true, description: 'Absolute path to the primary directory to search in. Defaults to the user home directory.' },
      limit:            { type: 'number', optional: true, description: 'Maximum number of results to return per directory (default 20).' },
      reindex:          { type: 'boolean', optional: true, description: 'Force re-index the directory(ies) before searching.' },
      includeSullaKnowledge: { type: 'boolean', optional: true, description: 'Whether to also search the bundled memory seed pack (default true). Set false to limit search to dirPath only.' },
      includeSullaDocs: { type: 'boolean', optional: true, description: 'Legacy alias for includeSullaKnowledge.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./meta_search'),
  },
  {
    name:        'read_file',
    description: 'Read the contents of a file with optional line range. Returns line-numbered content and the total line count. Can also list directory contents.',
    category:    'meta',
    schemaDef:   {
      path:      { type: 'string', description: 'Path to the file to read. Supports ~ for home directory.' },
      startLine: { type: 'number', optional: true, description: 'First line to read (1-indexed). Defaults to 1.' },
      endLine:   { type: 'number', optional: true, description: 'Last line to read (1-indexed). Defaults to end of file.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./read_file'),
  },
  {
    name:        'write_file',
    description: 'Write or overwrite file contents. Creates parent directories if needed. Restricted to the home directory.',
    category:    'observation',
    schemaDef:   {
      path:    { type: 'string', description: 'Path to the file to write. Supports ~ for home directory.' },
      content: { type: 'string', description: 'The full content to write to the file.' },
    },
    operationTypes: ['create', 'update'],
    loader:         () => import('./write_file'),
  },
  {
    name:        'recall_index_lookup',
    description: 'Check the Redis citation index for previously-researched digests BEFORE re-reading files or re-searching directories. Pass a topic and/or a list of file paths. Returns trusted digests for files verified unchanged (cheap content-hash check), drops stale entries automatically, and lists which paths/topics need fresh research.',
    category:    'memory',
    schemaDef:   {
      topic: { type: 'string', optional: true, description: 'Topic to look up (e.g. the subject of the user request — "github push auth", "sulla-mobile project"). Normalized internally.' },
      paths: { type: 'array', items: { type: 'string' }, optional: true, description: 'File paths to check for cached digests (e.g. SKILL.md or PROJECT.md paths you would otherwise read).' },
    },
    operationTypes: ['read'],
    loader:         () => import('./recall_index_lookup'),
  },
  {
    name:        'recall_index_store',
    description: 'Persist freshly-researched citation digests into the Redis citation index so future recall passes can reuse them without re-reading source files. Store one entry per file you read (path + the digest you produced), and optionally a topic with citation strings. Entries are verified against file content hashes and expire after 24h unless re-hit.',
    category:    'memory',
    schemaDef:   {
      files: {
        type:        'array',
        optional:    true,
        description: 'Array of {path, digest} objects — one per source file researched. The digest should be the full trusted-citation block produced for that file.',
        items:       {
          type:       'object',
          properties: {
            path:   { type: 'string', description: 'Path of the source file the digest cites.' },
            digest: { type: 'string', description: 'The trusted-citation digest for this file.' },
          },
        },
      },
      topic:     { type: 'string', optional: true, description: 'Topic to file these citations under for future topic lookups.' },
      citations: { type: 'array', items: { type: 'string' }, optional: true, description: 'Citation strings to store under the topic. Required when topic is set.' },
    },
    operationTypes: ['create', 'update'],
    loader:         () => import('./recall_index_store'),
  },
  {
    name:        'recall_conversations',
    description: 'List, search and read past conversations from the database (the Postgres agent transcript plus chat messages). action:"search" covers message text AND tool calls made by every agent, including sub-agent and worker jobs: each tool-call hit shows the tool name, its arguments as plain text, the result (trimmed, "[truncated]" when long), worked/FAILED/"no result recorded", the time, and the conversation or worker job (agent, job label, job id) it came from; matching conversations follow with title, message count and a snippet. Filters (combine with each other and the query; the query may be empty when a filter is set): tool, failedOnly, since, before, agent, jobId, conversationId, excludeConversationIds. action:"list" shows the most recent conversations; action:"read" renders one conversation\'s transcript by id.',
    category:    'memory',
    schemaDef:   {
      action:                 { type: 'enum', enum: ['list', 'search', 'read'], description: 'list: most recent conversations. search: find tool calls and message text across every agent\'s history (with filters). read: render one conversation transcript by id.' },
      query:                  { type: 'string', optional: true, description: 'search: text every hit must contain (each word, case-insensitive), matched against message text and tool names, arguments and results. Max 500 characters. May be empty when a filter is set.' },
      id:                     { type: 'string', optional: true, description: 'Conversation id (from a search result). Required for read.' },
      limit:                  { type: 'number', optional: true, description: 'Max results to show (search: default 10, max 50 tool calls and 50 conversations; list: default 20, max 50).' },
      tool:                   { type: 'string', optional: true, description: 'search: only calls of this tool, matched against the logged tool name: exact ("git_push"), namespaced ("github/git_push" also matches "sulla-native/github/git_push"), a prefix ending in "/" ("github/"), or a shell call running "sulla <tool>".' },
      failedOnly:             { type: 'boolean', optional: true, description: 'search: only tool calls that failed.' },
      since:                  { type: 'string', optional: true, description: 'search: only calls/messages at or after this time. ISO date/time or relative ("7d", "24h", "30m", "2w").' },
      before:                 { type: 'string', optional: true, description: 'search: only calls/messages before this time. ISO date/time or relative ("1d").' },
      agent:                  { type: 'string', optional: true, description: 'search: only this agent (agent slug, e.g. "sonnet-worker").' },
      jobId:                  { type: 'string', optional: true, description: 'search: only this agent job (e.g. "agent-job-123"), all its tasks.' },
      conversationId:         { type: 'string', optional: true, description: 'search: only this one conversation or thread id (related ids included).' },
      excludeConversationIds: { type: 'array', optional: true, items: { type: 'string' }, description: 'search: drop these conversations AND every sub-agent/worker job they launched (pass your own conversation id so you never find your own searching).' },
    },
    operationTypes: ['read'],
    loader:         () => import('./recall_conversations'),
  },
  {
    name:        'browse_tools',
    description: 'Discover available sulla CLI tools by category or keyword. Returns ready-to-run `sulla <category>/<tool>` commands with descriptions and parameter JSON. IMPORTANT: the commands it returns are NOT directly callable tools — you invoke each one by passing the full command string to the `exec` tool (e.g. exec({command: "sulla docker/ps \'{}\'"})). NEVER call execute_workflow for any command listed here — execute_workflow is only for named Sulla workflows. Call this before attempting any sulla CLI invocation you are unsure about.',
    category:    'meta',
    schemaDef:   {
      category: { type: 'string', optional: true, description: 'Tool category to list (e.g. docker, github, slack, redis, pg, playwright, calendar, chrome, vault, extensions, meta, agents, skills, bridge).' },
      query:    { type: 'string', optional: true, description: 'Keyword to search tool names and descriptions across all categories.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./browse_tools'),
  },
];
