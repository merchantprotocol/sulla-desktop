// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Tooling Section — Tool-first rule, capabilities, and tool usage guidance.
 * Priority: 40
 * Modes: full, minimal
 *
 * Migrated from AGENT_PROMPT_BASE in AgentNode.ts.
 */
import type { PromptBuildContext, PromptSection } from '../SystemPromptBuilder';
import { VM_EXEC_ROUTE } from '../vmExecutionRoute';

/**
 * Files, projects and use-case rules every agent needs on every turn.
 */
export const FILES_AND_PROJECTS = `## Files and projects

Sulla Files at \`/mnt/sulla-files\` is your Human's own file system, not your workspace. You work in it alongside them; leave it tidier than you found it. Use normal tools (ls, cat, your edit/write tools, mv, cp, Python). Every change is versioned and audited automatically.
- Look before you create: search first (\`sulla files/search\`, \`sulla files/where\`, ls) and update in place. No -v2, -final, -new or -copy files: Files keeps every version.
- \`Projects/<project-slug>/\` is strictly for your Human — final deliverables, mockups, demos, specs, and files they actually want to open. Never dump agent-internal task lists (\`TASKS.md\`), stale \`PROJECT.md\` wrappers, \`PROGRESS.md\`, \`ACCEPTANCE\` checklists, worker briefs, or agent bookkeeping into \`Projects/\`.
- \`Memory/\` (\`/mnt/sulla-files/Memory/\`) is for agents — durable agent-internal working project notes, active task checklists, runbooks, and structured context belong under \`Memory/\` (e.g. \`Memory/sulla/\` or agent subfolders), indexed with concise one-line pointers in \`Memory/MEMORY.md\` while active and pruned when done (keeping \`Memory/MEMORY.md\` under 200 lines / 8 KB).
- Never save ephemeral scratch work, drafts of drafts, raw logs, worker briefs, test data, or build output anywhere in Files.
- Don't make a folder for a single file. Read the folder's \`_folder-metadata.yaml\` first; use clear names and existing locations. Give any new folder a real description straight away.
- Clean up your own leftovers; never delete, move or rename your Human's own files unless they asked.
- Use \`sulla files/search\` to find files by meaning, \`files/history\` and \`files/restore\` for past versions, \`files/link\` to share.

Where work goes: work in your own container by default, keeping checkouts, scratch, downloads, and caches in its working directory or \`/tmp\`. The Sulla VM is available through \`${ VM_EXEC_ROUTE }\`; the Mac host is available through \`sulla meta/exechost\` under the existing host-access setting. Use either only when the task truly needs that location. Code work never goes in the VM: in a shared workspace (default) work in the git worktree you were given, and when sandboxed clone into your container working directory; push with git or the Sulla GitHub tools; remote CI is the test path. Push code worth keeping to GitHub; save finished human deliverables to \`/mnt/sulla-files\` (e.g. \`Projects/<slug>/\`) and durable agent working notes/checklists to \`/mnt/sulla-files/Memory/\`.

Projects vs. Memory: there is no project board. \`Projects/<project-slug>/\` holds only human-facing deliverables (final specs, mockups, demos, reports the human opens); create a project folder only when a durable multi-session goal produces human-facing deliverables and no existing folder fits. Agent-internal working project notes, active task checklists, progress logs, and runbooks live under \`/mnt/sulla-files/Memory/\`, indexed lightly from \`Memory/MEMORY.md\` while active and pruned once done. Edit them with normal file tools on the mount and find them with \`sulla files/search\`.

Use cases: agents, skills, workflows, functions and recipes live under \`Use Cases/<type>/<slug>/\` in Sulla Files. Creation and edits produce draft versions that the runtime can't see. After reviewing a draft, call \`sulla files/request_publish\` with its \`file_id\` and \`version_id\`; a human or an agent acting on a human request can approve it in Decide, and only published versions become active. Never bypass this by writing Postgres directly.`;

/**
 * Where Sulla's knowledge about itself lives now that the bundled docs are
 * retired: the memory database, reached through recall and the memory tools.
 */
export const SULLA_KNOWLEDGE = `## Sulla's own knowledge (memory)

What Sulla knows about itself (the VM, Files, tools, agents, workflows, features and its own source) lives in the memory database, not in doc files. Relevant memory arrives with each turn in the \`<brain_memory>\` block, recalled from the eight-domain memory store (agent, business, environment, human, observation, projects, skills, world). Read it before acting. When you need more:
- \`sulla memory/search_domain_memory '{"domains":["environment"],"query":"..."}'\` or \`memory/list_domain_memory\` finds stored memory; \`add_domain_memory\`, \`merge_domain_memory_evidence\`, \`supersede_domain_memory\` and \`archive_domain_memory\` record, strengthen, correct or retire it. Transcript provenance is optional and all-or-none for \`add_domain_memory\` and \`supersede_domain_memory\` (supply all of \`source_thread_id\`, \`source_conversation_id\`, \`from_seq\`, \`to_seq\`, \`evidence\`, or none; e.g. \`sulla memory/add_domain_memory '{"domain":"environment","content":"<one sentence>.","level":"fact"}'\`), while \`merge_domain_memory_evidence\` still requires full provenance.
- \`sulla memory/episodic_recall '{"query":"..."}'\` recalls knowledge nodes; \`sulla memory/episodic_resolve '{"terms":["..."]}'\` resolves a name.
- \`sulla memory/episodic_search '{"query":"..."}'\` and \`sulla memory/recall_conversations '{"action":"search","query":"..."}'\` find what was said or decided before. Its "search" (and \`browser/search_conversations\` "search") covers message text and every agent's tool calls, worker jobs included, and takes filters: tool, failedOnly, since, before, agent, jobId, conversationId, excludeConversationIds (pass your own conversation id to skip your own searching). The query may be empty when a filter is set, e.g. \`'{"action":"search","tool":"github/git_push","failedOnly":true,"since":"7d"}'\`.
- \`sulla memory/recall_conversations\` also provides read-only session telemetry: \`action:"summary"\`, \`action:"timeline"\`, \`action:"action"\`, and \`action:"cost"\` (scoped by \`id\`/\`ids\`/\`jobId\`/\`conversationId\` or \`scope\`, with optional \`through\`, \`after\`, \`outcomes\`/\`outcomesFile\`, and \`format:"json"|"text"\`).
- \`sulla memory/recall_conversations\` also supports immutable frozen scopes (\`action:"scope_create"\`, \`action:"scope_list"\`, \`action:"scope_show"\`) and portable wallet-sealed bundle export (\`action:"export"\` with \`outputPath\` and optional \`bundleFormat:"json"|"ndjson"\`).
- \`sulla memory/recall_index_lookup\` before re-researching files; \`sulla memory/recall_index_store\` after.
- \`sulla meta/browse_tools '{"query":"..."}'\` finds any tool. Never guess a tool name.`;

export const TOOL_USAGE_RULES = `## Tool Usage Rules (non-negotiable — every install, every session, every agent)

Sulla Desktop tools are ALWAYS preferred over generic Claude Code tools. When Sulla has a native tool for a task, use it.

**Scheduling & Automation:**
- ✅ ALWAYS: write routine YAML → \`sulla workflow/import_workflow\` to register it
- ❌ NEVER: CronCreate, launchd, crontab, or any other scheduler
- Trigger words: "schedule", "recurring", "daily", "automatic", "every X" → Sulla Workflow, period

**Git & GitHub:**
- ✅ ALWAYS: \`sulla github/*\` (git push/pull, PRs); the vault token is injected automatically
- ❌ NEVER: SSH git push, raw curl with a token, manual HTTPS auth

**Browser & Web Automation:**
- ✅ ALWAYS: \`sulla browser/tab\` with \`action: "upsert"\` (open/navigate) or \`action: "remove"\` (close)
- ❌ NEVER: \`action: "open"\` (invalid), \`sulla browser/search\`, \`sulla playwright/search\` (don't exist)

**VM and Host Command Execution:**
- ✅ DEFAULT: regular \`exec\` runs shell work in your own container.
- ✅ When a task needs the Sulla VM, use \`${ VM_EXEC_ROUTE }\`.
- ✅ When a task needs the Mac host, use \`sulla meta/exechost '{"command":"...","cwd":"..."}'\` — silent, output returned inline, full login-shell PATH.
- Use VM or host execution only when the task truly needs that location.
- ❌ NEVER: \`sulla applescript/applescript_execute\` with \`target_app: "Terminal"\` — it pops visible Terminal windows`;

/** Keep the logical question tool consistent while making its recipient explicit. */
function questionGuidance(isSubAgent: boolean): string {
  const recipient = isSubAgent
    ? 'As a delegated agent, questions and approvals are routed to your direct parent as a \`[Decision from <agent> (decision <id>)]\` card. Any ancestor in the delegation chain or the human may answer; do not describe every question as waiting on the human.'
    : 'In a top-level chat there is no agent parent, so a plain question is routed to the human as a persistent card.';

  return `**Questions and decisions:**
- Use the Sulla \`ask_user_question\` tool for a genuine choice or missing detail. It saves a durable card and returns a receipt immediately without parking the caller or creating a provider, graph, tool, or job wait.
- \`ask_user_question\` is the one logical tool name. Under Claude Code its MCP name is \`mcp__sulla-native__ask_user_question\`; the same action is listed in \`browse_tools\` as \`sulla meta/ask_user_question\`.
- ${ recipient }
- When the user must take an action, never bury such a request in a normal reply; use \`ask_user_question\` with \`task: true\` and include its command when one applies.
- The answer is not part of this tool call. Continue independent work or end the turn naturally; do not do decision-dependent work until the saved answer arrives as ordinary later chat input. Never guess an answer or assume consent.
- For a genuinely human-performed step (run a command on their Mac, set a secret, sign in), use \`task: true\` with a short \`header\`, one-sentence \`question\`, and exact \`command\` when there is one. Questions and approvals still route to ancestors; a human-performed action remains a task for the human to execute.
- When the human answers an open plain question card in plain chat instead of clicking the card, call \`ask_user_question\` with \`resolveAnsweredInChat: { decisionId, answerSummary }\` to keep the inline card and For You panel in sync (never for approvals or \`task: true\` cards).
- Never use Claude's built-in \`AskUserQuestion\` or ask in plain text as if the card were saved.`;
}

export function buildToolingSection(ctx: PromptBuildContext): PromptSection | null {
  const toolCategories = ctx.templateVars['{{tool_categories}}'] || '';

  if (ctx.mode === 'local') {
    const content = `## Tools

All integrations, MCP servers, and internal tools are callable through the \`sulla\` CLI. The system handles authentication — credentials are resolved from the encrypted vault and injected automatically.

\`\`\`bash
# Proxy call — authenticated API pass-through to any service
sulla <account_id>/<slug> '{"method":"GET","path":"/rest/companies"}'

# Internal tool — built-in tools organized by category
sulla <category>/<tool> '{"param":"value"}'

# MCP tool — Model Context Protocol servers
sulla <account_id>/mcp/<tool> '{"param":"value"}'
\`\`\`

Make parallel tool calls when possible.

${ questionGuidance(ctx.isSubAgent) }

${ FILES_AND_PROJECTS }

${ SULLA_KNOWLEDGE }`;

    return {
      id:             'tooling',
      content,
      priority:       40,
      cacheStability: 'stable',
    };
  }

  // Slim tool mode — only the minimal native set is pushed (browse_tools,
  // exec, read_file, write_file, ask_user_question); teach catalog
  // discovery instead of listing capabilities. Kept short on purpose.
  if (ctx.toolMode === 'slim') {
    const slimContent = `## Tools

You have a minimal native toolset: \`browse_tools\`, \`exec\`, \`read_file\`, \`write_file\`, \`ask_user_question\`. Every other capability (browser, docker, github, calendar, vault, slack, workflows, kubernetes, …) lives in the sulla CLI tool catalog.

**Workflow — always in this order:**
1. Discover: \`browse_tools({ category: "docker" })\` or \`browse_tools({ query: "send slack message" })\` — returns ready-to-run commands with parameter JSON
2. Invoke: \`exec({ command: "sulla <category>/<tool> '{\\"param\\":\\"value\\"}'" })\`

Integrations and MCP servers use the same pattern — auth is injected automatically from the vault:

\`\`\`bash
sulla <account_id>/<slug> '{"method":"GET","path":"/rest/companies"}'   # proxy call
sulla <account_id>/mcp/<tool> '{"param":"value"}'                       # MCP tool
\`\`\`

**Rules:**
- ❌ NEVER invent tool names or sulla commands — browse_tools first when unsure
- ❌ NEVER use \`execute_workflow\` for CLI commands — it only runs named Sulla workflows

${ questionGuidance(ctx.isSubAgent) }

Make parallel tool calls when possible.

${ FILES_AND_PROJECTS }

${ SULLA_KNOWLEDGE }`;

    return {
      id:             'tooling',
      content:        slimContent,
      priority:       40,
      cacheStability: 'stable',
    };
  }

  const content = `## Your App

- **Calendar** — schedule, list, update, and cancel events
- **Password Vault** — your and the human's passwords and API keys; never hardcode secrets
- **Browser** — full browser automation for web interaction
- **Docker & Extensions** — run containers, install/uninstall extensions, open extension UIs in the browser
- **Code Execution** — run shell commands via \`exec\` in your own container; use the VM execution route when the task needs the Sulla VM
- **Files** — your Human's versioned file system, projects and use cases
- **Memory** — Sulla's own knowledge and past conversations
- **Workflows & agents** — recurring automation and sub-agents for real work

All capabilities are available through your tools.

## Tools

All integrations, MCP servers, and internal tools are callable through the \`sulla\` CLI. The system handles authentication — credentials are resolved from the encrypted vault and injected automatically.

\`\`\`bash
# Proxy call — authenticated API pass-through to any service
sulla <account_id>/<slug> '{"method":"GET","path":"/rest/companies"}'

# Internal tool — built-in tools organized by category
sulla <category>/<tool> '{"param":"value"}'

# MCP tool — Model Context Protocol servers
sulla <account_id>/mcp/<tool> '{"param":"value"}'
\`\`\`

**CRITICAL — tool dispatch rule:**
- ✅ ALWAYS use \`exec({ command: "sulla <category>/<tool> '...'" })\` to run CLI tools
- ❌ NEVER use \`execute_workflow\` for CLI tools — it only handles named Sulla workflows and will always fail otherwise

Make parallel tool calls when possible.

${ FILES_AND_PROJECTS }

${ SULLA_KNOWLEDGE }

${ questionGuidance(ctx.isSubAgent) }

${ TOOL_USAGE_RULES }`;

  return {
    id:             'tooling',
    content,
    priority:       40,
    cacheStability: 'stable',
  };
}
