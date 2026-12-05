<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
# Chat Drawer plugin (`com.sulla.chat-drawer`)

The built-in Chat Drawer rebuilt as a sandboxed marketplace plugin on the plugin SDK. Same
tabs (Sulla, Results, For You, Files, and Artifacts when the chat has any), same look, but it
reads the active chat only through `window.sullaPlugin` and can only *jump* to things
(`navigate.*`). It never answers, approves, denies, dismisses, sends or deletes. The built-in
drawer is untouched; both can be open side by side.

| Path | What |
|---|---|
| `package/` | The plugin package (what gets zipped): `sulla-plugin.json`, `panel.html`, `panel.css`, `icon.svg`, `js/` |
| `package/js/DrawerApp.js` | Shell: tab bar with counts, active panel, theme, reload on chat switch |
| `package/js/*Tab.js` | One controller per tab on a shared `TabController` (snapshot + live topic, revoked/unavailable states) |
| `package/vendor/` | Bundled SDK client (generated, gitignored) |
| `scripts/build.mjs` | Bundles the SDK client, validates, packs `dist/com.sulla.chat-drawer-<version>.zip`, prints sha256 |

Permissions: `chat.agents.read`, `chat.results.read`, `chat.decisions.read`, `chat.files.read`,
`chat.artifacts.read`, `chat.navigate`. No network, no storage.

```sh
node plugins/chat-drawer/scripts/build.mjs   # needs the repo's dependencies (esbuild)
```

Tests: `pkg/sulla-desktop/agent/tests/Unit/Plugins/ChatDrawerPlugin*.spec.ts`.
