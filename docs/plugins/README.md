# Building Sulla Desktop plugins

A **plugin** adds real UI to Sulla Desktop (a chat-header button, a side panel next to the
chat, a settings page, a sidebar entry) without changing Desktop itself. It is a small
web app (HTML, CSS, JavaScript) that Sulla runs in a locked-down sandbox and that talks to
Desktop only through a versioned, permissioned message bridge.

You build it, check it with `sulla-plugin validate`, package it with `sulla-plugin pack`,
submit it to the Sulla marketplace, and after an admin approves it, users install it from
the marketplace.

- Starter: [`examples/plugins/hello-plugin/`](../../examples/plugins/hello-plugin/)
- SDK and CLI: [`packages/plugin-sdk/`](../../packages/plugin-sdk/) (`@sulla/plugin-sdk`)
- Security model and the hostile test plugin: [security.md](security.md)

## Contents

1. [Concepts](#concepts)
2. [Plugins are not extensions](#plugins-are-not-extensions)
3. [Package layout](#package-layout)
4. [Manifest reference](#manifest-reference-sulla-pluginjson)
5. [Permissions](#permissions)
6. [UI slots](#ui-slots)
7. [The bridge and the SDK](#the-bridge-and-the-sdk)
8. [Data shapes](#data-shapes)
9. [Theming](#theming)
10. [Limits](#limits)
11. [Build → validate → pack → submit → install](#build--validate--pack--submit--install)
12. [Troubleshooting](#troubleshooting)

## Concepts

| Term | Meaning |
|---|---|
| **Plugin** | A marketplace package (`kind: plugin`) with its own UI that runs inside Sulla Desktop, sandboxed. |
| **Manifest** | `sulla-plugin.json` at the package root: identity, version, permissions, UI slots. |
| **Slot** | A place in Desktop's UI your plugin can fill: `chat_header_action`, `chat_side_panel`, `settings_page`, `sidebar_entry`. |
| **View** | One rendered page of your plugin in a slot. Each view is its own sandboxed web page with its own process. |
| **Bridge** | `window.sullaPlugin`, the only way a view talks to Desktop: `request(method, params)` and `subscribe(topic, cb)`. |
| **Protocol v1** | The bridge's methods, topics, data shapes and errors. Your manifest's `sullaApi` range says which versions you support. |
| **Grant** | A permission the user approved at install. Deny by default: a method you weren't granted fails with `permission_denied`. |
| **Active chat** | The chat the user is looking at. Plugins only ever see the active chat, never a list of chats or another chat's data. |

## Plugins are not extensions

Sulla also has **extensions** (recipes, functions and integrations that usually run as
Docker containers or server-side hooks). Plugins are a different thing:

| | Plugin | Extension |
|---|---|---|
| Runs | In Sulla Desktop, as a sandboxed web view | In Docker or the agent runtime |
| Adds | UI in Desktop slots | Services, tools, workflow steps, hooks |
| Talks to Desktop | Only `window.sullaPlugin` (protocol v1) | Tool and hook contracts |
| Uses Docker | Never | Often |
| Marketplace kind | `plugin` | `recipe`, `function`, `integration`, … |

If you want to add a button or a panel, build a plugin. If you want to run a service or
give agents a new tool, build an extension (see `examples/extensions/`).

## Package layout

A plugin package is a zip with `sulla-plugin.json` at its root and the files it names:

```
hello-plugin/
├── sulla-plugin.json      required, at the root
├── icon.svg
├── panel.html             entry for chat_side_panel
├── panel.js
├── settings.html          entry for settings_page
├── settings.js
├── theme.js
└── styles.css
```

Rules (checked by `sulla-plugin validate` and again by Desktop at install):

- At most **20 MB unzipped** and **2,000 files**.
- Relative POSIX paths only. Each path segment uses letters, digits and `. _ @ + -`.
  No `..`, no absolute paths, no backslashes.
- **No symlinks** and no special files.
- `sulla-plugin pack` skips anything whose name starts with `.` (`.git`, `.DS_Store`, …).
- Use relative URLs between your files (`<script src="panel.js">`). Your files are served
  from your plugin's own origin, `sulla-plugin://<id>/`.
- Ship everything you need inside the package. Your view can't load scripts, fonts or
  styles from the internet (see [Permissions](#permissions)).

## Manifest reference (`sulla-plugin.json`)

```json
{
  "apiVersion": "sulla-plugin/v1",
  "id": "com.example.hello-plugin",
  "name": "Hello Plugin",
  "version": "1.0.0",
  "author": { "name": "Example Developer", "url": "https://example.com" },
  "description": "Lists the agents working in the active chat.",
  "icon": "icon.svg",
  "sullaApi": "^1.0.0",
  "permissions": ["chat.agents.read", "chat.navigate", "storage"],
  "network": { "origins": [] },
  "contributions": {
    "chat_header_action": { "title": "Hello agents", "icon": "icon.svg", "opens": "chat_side_panel" },
    "chat_side_panel":    { "title": "Hello agents", "entry": "panel.html", "defaultWidth": 320 },
    "settings_page":      { "title": "Hello Plugin", "entry": "settings.html" }
  }
}
```

| Field | Required | Rules |
|---|---|---|
| `apiVersion` | yes | Exactly `"sulla-plugin/v1"`. |
| `id` | yes | `^[a-z0-9][a-z0-9.-]{2,63}$`. Reverse-DNS is recommended (`com.yourco.name`). Never changes between versions. |
| `name` | yes | Up to 80 characters. |
| `version` | yes | Strict semver (`1.0.0`, `1.2.0-beta.1`). No `v` prefix. Each marketplace upload needs a new version. |
| `author` | yes | `{ "name": "…" }`, up to 120 characters, with an optional `https://` `url`. |
| `description` | no | Up to 2,000 characters. Shown on the listing and the install screen. |
| `icon` | no | A file in the package (SVG recommended). |
| `sullaApi` | yes | A semver range of the plugin API you support, for example `^1.0.0`. It must include the running Desktop's plugin API version (today `1.0.0`). Supported: `^`, `~`, `>=`, `>`, `<=`, `<`, `=`, `1.x`, `*`, spaces (AND) and `\|\|` (OR). Hyphen ranges are not supported. |
| `permissions` | yes | Array, possibly empty, of the permissions below. No duplicates. |
| `network.origins` | no | `https` origins (`https://api.example.com`, no path) your views may call. A non-empty list requires the `network` permission. |
| `contributions` | yes | At least one slot. See [UI slots](#ui-slots). |

Anything else is rejected: unknown top-level fields, unknown slots, unknown fields inside a
slot, unknown permissions, an entry file that isn't in the package, a bad id, version or
range. `sulla-plugin validate` lists every problem at once.

## Permissions

Plugins get nothing by default. Each permission you declare is shown to the user before
install, can be revoked any time in **Settings › Plugins**, and is enforced in Desktop's main
process on every call and every pushed event (not just hidden in the UI).

| Permission | Lets your views | Methods and topics |
|---|---|---|
| `chat.agents.read` | See the active chat's agents and their latest check-ins | `chat.agents.list`, topic `chat.agents` |
| `chat.results.read` | See results returned in the active chat | `chat.results.list`, topic `chat.results` |
| `chat.decisions.read` | See the active chat's open and past decisions, **read-only** | `chat.decisions.list`, topic `chat.decisions` |
| `chat.files.read` | See the active chat's files (names, kinds, sizes) | `chat.files.list`, topic `chat.files` |
| `chat.artifacts.read` | See the active chat's artifacts | `chat.artifacts.list`, topic `chat.artifacts` |
| `chat.navigate` | Jump the core UI to a message, decision card, artifact or file | `navigate.toMessage`, `navigate.toDecision`, `navigate.toArtifact`, `navigate.toFile` |
| `storage` | Keep up to 1 MB of plugin-local key/value data | `storage.get`, `storage.set` |
| `network` | Call the `https` origins listed in `network.origins` | `fetch`/XHR/WebSocket to those origins only |

Always available, no grant needed: `host.info`, `theme.tokens`, topic `theme`, topic
`host.thread`.

There is deliberately **no** permission for: vault items or tokens, Sulla settings, other
chats, sending or posting messages, answering, approving or denying decisions, paying,
deleting, the shell, or files outside the active chat's own file list. A plugin can never
act on a decision: show it and call `navigate.toDecision` so the user answers in core.

When an update adds a permission, it installs only after the user approves the new set.
When the user revokes a permission, the next call fails with `permission_denied` and any
subscription to its topics is closed (you receive a `bridge.revoked` event, see below).

## UI slots

Every slot is optional; declare at least one.

| Slot | Fields | Where it appears |
|---|---|---|
| `chat_header_action` | `title`, `icon?`, `opens: "chat_side_panel"` | An icon button in the chat header that opens and closes your side panel. Requires `chat_side_panel`. |
| `chat_side_panel` | `title`, `entry` (`.html`), `defaultWidth?` (integer 240–960) | A resizable panel to the right of the active chat (an overlay on narrow windows). |
| `settings_page` | `title`, `entry` (`.html`) | Your page under Settings › Plugins. |
| `sidebar_entry` | `title`, `icon?`, `entry` (`.html`) | An entry in the app sidebar that opens your view. |

Each view (`entry`) is a full page. `host.info` tells a view which slot it is rendering in.

## The bridge and the SDK

Inside every view, Desktop exposes exactly one global:

```ts
window.sullaPlugin.request(method: string, params?: object): Promise<any>
window.sullaPlugin.subscribe(topic: string, cb: (data) => void): () => void   // returns unsubscribe
```

You can call it directly (the hello-plugin does, so it needs no build step) or use the
typed SDK if you bundle your plugin:

```ts
import { SullaPluginClient, SullaPluginError } from '@sulla/plugin-sdk';

const sulla = SullaPluginClient.fromWindow();

// Snapshot + live updates in one call; returns a stop function.
const stop = sulla.chat.agents.watch(rows => render(rows), error => showError(error.code));

// Jump to the message an agent posted.
await sulla.navigate.toMessage(row.messageId);

// The user switched chats: reload.
sulla.host.onThreadChanged(() => reload());

// Theme tokens, applied as CSS variables, kept in sync.
sulla.theme.watch(theme => sulla.theme.apply(theme, document.documentElement));

window.addEventListener('unload', () => sulla.dispose());
```

### Methods (protocol v1)

| Method | Params | Result | Needs |
|---|---|---|---|
| `host.info` | | `{ protocol: 1, sdkRange, pluginId, version, slot, permissions }` | nothing |
| `theme.tokens` | | `{ mode: 'light' \| 'dark', tokens: { name: value } }` | nothing |
| `chat.agents.list` | | `AgentRow[]` | `chat.agents.read` |
| `chat.results.list` | | `ResultItem[]` | `chat.results.read` |
| `chat.decisions.list` | | `{ open: number, items: DecisionItem[] }` | `chat.decisions.read` |
| `chat.files.list` | | `FileItem[]` | `chat.files.read` |
| `chat.artifacts.list` | | `ArtifactItem[]` | `chat.artifacts.read` |
| `navigate.toMessage` | `{ messageId }` | | `chat.navigate` |
| `navigate.toDecision` | `{ decisionId }` | | `chat.navigate` |
| `navigate.toArtifact` | `{ artifactId }` | | `chat.navigate` |
| `navigate.toFile` | `{ fileId }` | | `chat.navigate` |
| `storage.get` | `{ key }` | the stored value or `undefined` | `storage` |
| `storage.set` | `{ key, value }` | | `storage` |

Every list is for the **active chat**. There is no thread id parameter: Desktop decides
which chat you see from the view itself, and ignores or rejects anything you send to the
contrary.

### Topics

| Topic | Data | Needs |
|---|---|---|
| `chat.agents` | `AgentRow[]` (full list) | `chat.agents.read` |
| `chat.results` | `ResultItem[]` | `chat.results.read` |
| `chat.decisions` | `{ open, items }` | `chat.decisions.read` |
| `chat.files` | `FileItem[]` | `chat.files.read` |
| `chat.artifacts` | `ArtifactItem[]` | `chat.artifacts.read` |
| `theme` | `{ mode, tokens }` | nothing |
| `host.thread` | `{ changed: true }` (the active chat changed; reload) | nothing |
| `bridge.revoked` | `{ topic }` (the user revoked that topic's permission) | nothing |

Subscriptions are explicit: the first listener on a topic sends `bridge.subscribe {topic}`
to Desktop and the last one leaving sends `bridge.unsubscribe {topic}`. Desktop checks the
permission when you subscribe and pushes only topics you subscribed to and are still
granted. The SDK does this for you; one SDK subscription per topic is shared by all of your
listeners. With the SDK, `sulla.onRevoked(({ topic }) => …)` tells you when a topic was
closed by a revoke.

### Errors

Every failed call rejects with one of six codes. The SDK throws `SullaPluginError` with
`.code` set; any other code from the host is reported as `unavailable`.

| Code | Meaning | What to do |
|---|---|---|
| `permission_denied` | Not declared, not granted, or revoked | Explain and point to Settings › Plugins |
| `invalid_params` | Missing or malformed params | Fix the call |
| `not_found` | The item no longer exists in the active chat | Refresh your list |
| `rate_limited` | Over 50 requests/s (burst 100) | Back off; prefer subscriptions over polling |
| `unavailable` | Desktop could not answer (or the SDK timed out after 15 s) | Retry later |
| `unknown_method` | Not a protocol v1 method | Check `host.info().protocol` |

## Data shapes

No shape ever contains a thread id, a file-system path or a token. Times (`at`, `createdAt`, `updatedAt`) are strings.

```ts
AgentRow     { id, label, agent, status: 'running'|'parked'|'done'|'failed'|'blocked'|'stopped',
               lastCheckin?: { summary, at }, blockers?: string[], messageId? }
ResultItem   { id, title, summary?, status?, at, messageId? }
DecisionItem { id, title, kind: 'question'|'approval', status: 'open'|'answered'|'dismissed'|'expired',
               createdAt, messageId? }
FileItem     { id, name, kind, size?, updatedAt? }
ArtifactItem { id, title, kind, updatedAt? }
```

TypeScript definitions for all of this are in `@sulla/plugin-sdk` (`packages/plugin-sdk/src/protocol/v1.ts`).

## Theming

Sulla's style is bright and light by default, with a dark mode. Don't hard-code colors:
call `theme.tokens` and copy each token onto your page as a CSS variable, then subscribe to
`theme` so you follow the user's changes live.

```js
const theme = await window.sullaPlugin.request('theme.tokens');
for (const [name, value] of Object.entries(theme.tokens)) {
  document.documentElement.style.setProperty(name.startsWith('--') ? name : `--${name}`, value);
}
document.documentElement.dataset.theme = theme.mode;
```

Then use the variables with a sensible fallback, as `hello-plugin/styles.css` does:

```css
body { background: var(--surface-1, #fff); color: var(--text, #1f2328); }
```

The exact token names come from Desktop's whitelist; read them from `theme.tokens` rather
than assuming them, and always give a fallback.

## Limits

| Limit | Value | When exceeded |
|---|---|---|
| Requests per view | 50/s, burst 100 | `rate_limited` |
| Sustained flood | more than 500 requests in 5 s | the view is killed and marked **failed (flooded)** |
| Unresponsive view | 5 s (for example a busy loop) | the view is killed and marked **unresponsive** |
| Storage | 1 MB per plugin | `storage.set` fails |
| Package | 20 MB unzipped, 2,000 files | rejected by `validate`, `pack` and install |

Also blocked inside a view: Node.js (`require`, `process`), any Electron API, reaching the
Desktop window (`window.top`/`parent`), popups (`window.open`), navigating away from your
own pages, downloads, browser permission prompts (camera, notifications, …), and any
network request except your own files and your declared, granted `https` origins.
Loopback and private network addresses are always blocked, even if declared.

## Build → validate → pack → submit → install

### 1. Build

Copy the starter and change `id`, `name`, `author` and `version`:

```sh
cp -R examples/plugins/hello-plugin my-plugin
```

Any toolchain works (plain files, Vite, esbuild, …) as long as the folder you pack holds
`sulla-plugin.json` and every file it names. If you bundle, pack your build output folder,
not your source folder.

### 2. Validate

`@sulla/plugin-sdk` is not on npm yet. Build the CLI once from a Sulla Desktop checkout
(it has no runtime dependencies; `npm install` only fetches TypeScript to compile it):

```sh
cd packages/plugin-sdk && npm install && npm run build && cd ../..
node packages/plugin-sdk/dist/cli/bin.js validate my-plugin
```

Below, `sulla-plugin` means `node packages/plugin-sdk/dist/cli/bin.js` (or `npx sulla-plugin`
once the package is published).

```sh
sulla-plugin validate my-plugin
```

The command prints every problem (`✗`), warnings (`⚠`) and skipped dot-files, and exits
`0` (valid), `1` (invalid) or `2` (bad command line). It applies the same rules Desktop
applies at install.

### 3. Pack

```sh
sulla-plugin pack my-plugin            # writes ./<id>-<version>.zip
sulla-plugin pack my-plugin --out dist/my-plugin.zip
```

`pack` validates first and writes nothing if the plugin is invalid. The zip is
deterministic: the same files always produce the same bytes (sorted entries, fixed
timestamps and modes, no extra metadata), so you can rebuild it and compare. It prints the
zip's sha256; that is the digest Sulla Cloud signs when your submission is approved.

### 4. Submit to the marketplace

Submission is two calls to the Sulla Cloud marketplace API while signed in to your Sulla
account (the same flow Desktop's publish tools use for every kind):

1. `POST /marketplace/submit-manifest` with
   `{ "kind": "plugin", "name": …, "description": …, "version": …, "manifest": <your sulla-plugin.json> }`.
   It returns the new listing's `id`.
2. `PUT /marketplace/templates/<id>/bundle` with the zip as the body
   (`Content-Type: application/zip`).

The listing is now **`pending`**. It is not visible or installable until a Sulla admin
reviews it (the permissions you request are shown to the reviewer) and approves it. On
approval, Sulla Cloud signs the sha256 of your exact zip with the marketplace key. To ship
a change, bump `version`, pack again, and submit again; each version goes through review.

### 5. Install

Users open **Marketplace** in Sulla Desktop, find your plugin, and click **Install**.
Desktop shows your name, version, publisher and every permission you request, and installs
only after the user agrees. Desktop then:

- refuses the package unless its signature verifies against a pinned Sulla marketplace key
  (there is no "install unsigned anyway"),
- validates the manifest and files again,
- stores the files read-only and re-checks their hash every time it loads them,
- shows your slots (header button, side panel, settings page, sidebar entry).

Users manage installed plugins in **Settings › Plugins**: enable or disable, see and revoke
permissions, see the version, and uninstall (which deletes every version, its grants and
its storage).

There is no side-loading: every install, including your own testing, goes through a signed
marketplace listing. Sulla's own team can iterate against the staging Cloud (Desktop
started with `SULLA_CLOUD_ORIGIN` pointing at staging trusts the staging signing key).

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `window.sullaPlugin` is undefined | The page was opened outside Sulla, or it isn't one of your manifest entries. |
| `permission_denied` on a list | Not declared in `permissions`, or the user revoked it. |
| Live updates stop | The user revoked the permission (`bridge.revoked`), or you unsubscribed your last listener. |
| `fetch` fails with a network error | The origin isn't in `network.origins`, you lack the `network` grant, or it's a private/loopback address. |
| Your view shows "failed" or "unresponsive" | You exceeded the request flood limit or blocked the page for more than 5 s. |
| Install refused: signature | The listing isn't approved yet, or the package changed after signing. |
