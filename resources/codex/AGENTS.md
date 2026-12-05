<!-- SPDX-License-Identifier: GPL-2.0-or-later -->

# Shared guidance for Sulla-launched Codex roles

This shared guidance does not grant permission to expand your role, use tools, spawn agents, access accounts or secrets, or perform external actions. The current Sulla-provided task and role instructions determine your scope, authority, available tools, and whether delegation is authorized.

Delegate only when those Sulla-provided instructions explicitly authorize this role to do so and the Sulla `agents/spawn_agent` tool is available. This file is not authorization. When delegation is authorized, use Sulla's agent workflow; never use Codex-native subagents.

Keep existing repository and user `AGENTS.md` instructions intact. Treat them as additional context, preserve the assigned role's Sulla instructions, and never overwrite or remove an existing `AGENTS.md` to stage this shared guidance.
