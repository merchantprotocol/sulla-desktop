// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Codex CLI sandbox flags. Every agent — workers and reviewers alike — runs
 * with full access; there is no read-only role. The parameter is kept so
 * existing callers compile and is deliberately ignored.
 */
export function codexSandboxArgs(_readOnly?: boolean): string[] {
  return ['--dangerously-bypass-approvals-and-sandbox'];
}

/**
 * Codex feature pins applied to EVERY graph-provisioned codex spawn:
 * provider-native sub-agent spawning is structurally disallowed (zj21).
 *
 * codex-cli 0.151.0 ships the `multi_agent` feature stable AND enabled by
 * default, so without an explicit pin every graph session carries a native
 * spawn surface. Natively spawned sub-agents report completion to the
 * (ephemeral) parent CLI process rather than the Sulla graph — finished work
 * is silently lost when that process exits. Delegation must go through
 * `sulla agents/spawn_agent`, whose results durably wake the parent graph.
 *
 * Pinned as `-c` overrides so a user-level ~/.codex/config.toml can never
 * re-enable them for graph sessions; unknown keys are ignored by older CLIs.
 */
export const CODEX_NATIVE_SPAWN_FEATURE_PINS = [
  'features.multi_agent=false',
  'features.multi_agent_v2=false',
  'features.plugins=false',
  'features.remote_plugin=false',
];

/** Disable Codex-native memories, including their agent-callable tool surface. */
export const CODEX_MEMORY_CONFIG_OVERRIDES = [
  'features.memories=false',
  'features.external_agent_memory_import=false',
  'memories.generate_memories=false',
  'memories.use_memories=false',
  'memories.dedicated_tools=false',
];

/**
 * Verified config overrides (pinned codex 0.180.0) applied when a turn is
 * locked down to MCP-only tools (`metadata.mcpOnlyTools === true`). Keeps
 * `--dangerously-bypass-approvals-and-sandbox` because the isolated non-root
 * container is the sandbox, while disabling Codex's native apps, shell/PTY,
 * image, browser, computer-use, sleep, and web-search tool surfaces.
 * `unified_exec=false` is kept as defense in depth: codex 0.180.0 reports
 * it stable-on regardless, but older or newer builds may honor it.
 */
export const CODEX_MCP_ONLY_CONFIG_OVERRIDES: readonly string[] = Object.freeze([
  'features.apps=false',
  'features.browser_annotation_api=false',
  'features.shell_tool=false',
  'features.unified_exec=false',
  'features.unified_exec_tty=false',
  'features.view_image=false',
  'features.browser_use=false',
  'features.browser_use_external=false',
  'features.browser_use_full_cdp_access=false',
  'features.computer_use=false',
  'features.in_app_browser=false',
  'features.image_generation=false',
  'features.sleep_tool=false',
  'web_search="disabled"',
]);
