# Plugin examples

Sulla Desktop **plugins** (sandboxed UI packages from the marketplace, see
[`docs/plugins/`](../../docs/plugins/README.md)). Not to be confused with
[`examples/extensions/`](../extensions/), which are Docker/agent-runtime add-ons.

| Example | What it shows | Permissions |
|---|---|---|
| [`hello-plugin`](hello-plugin/) | The starter. A chat-header button opens a side panel that lists the active chat's agents, updates live, follows the Sulla theme, and jumps to an agent's message. A settings page stores one preference. No build step. | `chat.agents.read`, `chat.navigate`, `storage` |
| [`hostile-test-plugin`](hostile-test-plugin/) | **Test only, never publish live.** Tries to escape the sandbox and reports each attack on screen. See [security.md](../../docs/plugins/security.md). | `chat.agents.read` |

Check and package either one with the SDK CLI (`packages/plugin-sdk`):

```sh
node packages/plugin-sdk/dist/cli/bin.js validate examples/plugins/hello-plugin
node packages/plugin-sdk/dist/cli/bin.js pack examples/plugins/hello-plugin --out /tmp/hello-plugin.zip
```

The examples don't publish anything. Submitting to the marketplace is a separate, reviewed
step (the listing stays `pending` until an admin approves it).

## hello-plugin files

| File | Role |
|---|---|
| `sulla-plugin.json` | Manifest: id, version, permissions, the three slots |
| `panel.html`, `panel.js` | `chat_side_panel`: agents list, live updates (`chat.agents`), reload on chat switch (`host.thread`), Jump button (`navigate.toMessage`) |
| `settings.html`, `settings.js` | `settings_page`: `host.info` and one `storage` setting |
| `theme.js`, `styles.css` | `theme.tokens` applied as CSS variables, kept live via the `theme` topic |
| `icon.svg` | Plugin and header-button icon |
