<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
# First-party plugins

Sulla's own **plugins** live here: sandboxed UI packages built on the plugin SDK
(`packages/plugin-sdk`) and published through the marketplace like any third-party plugin.
They read data only through the SDK bridge, never through app internals. Not to be confused
with `examples/plugins/` (samples for developers) or extensions (Docker recipes).

| Plugin | What it is | Build |
|---|---|---|
| [`chat-drawer`](chat-drawer/) | The Chat Drawer (Sulla, Results, For You, Files, Artifacts tabs) as a plugin | `node plugins/chat-drawer/scripts/build.mjs` |
