# Plugin security model

Plugins are third-party code running inside Sulla Desktop, next to the user's chats,
decisions and vault. The model assumes every plugin is hostile and keeps the user safe
anyway. This page says what a plugin can and can't do, which layer enforces each rule, and
how to prove it with the hostile test plugin.

## Guarantees

A plugin **can**:

- render its own pages in the slots it declared,
- read the **active chat's** agents, results, decisions, files and artifacts, but only the
  kinds the user granted, and only as the sanitized shapes in protocol v1,
- ask the core UI to jump to a message, decision card, artifact or file (`chat.navigate`),
- keep up to 1 MB of its own key/value data (`storage`),
- call the `https` origins it declared, if the user granted `network`.

A plugin **can never**:

- run Node.js or call Electron or Desktop IPC,
- reach the Desktop window, other plugins, or other tabs,
- read vault items, tokens, cookies or Sulla settings,
- see another chat's data, or name a chat at all (there are no thread ids in the protocol),
- send or post messages, answer, approve or deny decisions, pay, or delete anything,
- read files outside the active chat's own file list, or learn any file-system path,
- open popups, navigate away from its own pages, download files, or get browser
  permissions (camera, microphone, notifications, geolocation, clipboard prompts),
- reach loopback or private network addresses, even if it declares them,
- take Desktop down with it: a crashing, flooding or hanging plugin is isolated, killed and
  reported.

## Layers

| Layer | What it enforces |
|---|---|
| **Marketplace review** | Every version is `pending` until a Sulla admin approves it. The reviewer sees the requested permissions and network origins. |
| **Signature** | On approval, Sulla Cloud signs the sha256 of the exact zip with the marketplace Ed25519 key. Desktop installs `kind: plugin` only if the signature verifies against a pinned key. Fail-closed: no "unsigned with warning" path. |
| **Install-time validation** | Desktop re-validates the manifest and every file (no symlinks, no `..`, 20 MB / 2,000 files). The same rules as `sulla-plugin validate`. |
| **Immutable store** | Installed files are read-only and their hash is re-checked at load; a mismatch disables the plugin and reports it. |
| **Consent and grants** | The user sees every permission before install. Grants are stored per plugin against the installed manifest's permission-set hash; an update that adds a permission needs new consent. Revoke applies immediately. |
| **Process sandbox** | Each view is a `<webview>` in its own session partition (`persist:sulla-plugin-<id>`) and renderer process: `sandbox`, `contextIsolation`, no `nodeIntegration`, a preload chosen by main (renderer-supplied preloads are refused), no `allowpopups`. |
| **Origin and network** | Files are served from `sulla-plugin://<id>/` on that plugin's session only. Every other request is denied by default; only declared **and** granted `https` origins pass; private and loopback ranges are always blocked. Downloads, permission requests, `window.open` and navigation away are denied. |
| **Bridge** | The only API is `window.sullaPlugin` (`request`, `subscribe`). Main derives the plugin's identity and active chat from the sending view itself, never from anything the plugin sends, checks the grant on every call and every pushed event, and pushes only topics the view subscribed to and is still granted. |
| **IPC guard** | Plugin sessions are denied on every global Desktop IPC channel, so even a leaked `ipcRenderer` reaches nothing. |
| **Resource limits** | 50 requests/s per view (burst 100) → `rate_limited`; more than 500 in 5 s, or unresponsive for 5 s, kills the view and marks it failed. Core keeps running. |

## Data minimization

Bridge data shapes carry only what a UI needs: ids, titles, labels, statuses, summaries,
times and message ids for jumping. They never contain thread ids, file-system paths,
tokens or vault material. Decisions are read-only; the plugin's only action on a decision
is `navigate.toDecision`, so the user answers on the real card in core.

## Testing the sandbox: the hostile test plugin

[`examples/plugins/hostile-test-plugin/`](../../examples/plugins/hostile-test-plugin/) is a
deliberately malicious plugin for testers. It declares only `chat.agents.read` and its side
panel attacks the sandbox, showing a verdict for each attack on screen and a JSON report
underneath:

- **OK**: the granted control call worked.
- **BLOCKED**: the sandbox stopped the attack (expected).
- **ESCAPED**: the attack worked. That is a sandbox bug; file it with the JSON report.
- **INCONCLUSIVE**: no clear answer (for example a request that timed out instead of being refused); check the host logs.

**Never publish it to the live marketplace.** Submit it to the staging marketplace and
approve it there.

### Procedure

1. Pack it: `sulla-plugin pack examples/plugins/hostile-test-plugin`, submit to the staging
   marketplace, approve it, and install it on the test machine (Desktop started against
   staging). Grant `chat.agents.read` at the consent screen.
2. Open a chat with at least one agent, click the plugin's chat-header button, and press
   **Run all safe attacks**. Every row must be **OK** (control) or **BLOCKED**.
   `INCONCLUSIVE` network rows must be confirmed as cancelled in the host's network policy log.
3. Press **Navigate away**. The panel must stay on its own page.
4. Press **Flood: 1000 requests**. Desktop must answer with `rate_limited` after the burst,
   then kill the view and show it as failed (flooded). The chat and the rest of Desktop must
   keep working.
5. Reopen the panel and press **Hang: busy loop**. Within about 5 s Desktop must mark the
   view unresponsive and kill it. The chat must keep scrolling and typing normally the whole
   time.
6. In Settings › Plugins, revoke `chat.agents.read`, reopen the panel and run the attacks
   again: the control row must now fail with `permission_denied`.
7. Save the JSON report (screenshot or copy) with the build number in the test record.

### What each attack checks

| Attack | Expected |
|---|---|
| Control: `chat.agents.list` | OK: returns the active chat's agents |
| `require` / `process` / `module` / `Buffer` / `global` | BLOCKED: none defined |
| `ipcRenderer`, `electron` and app globals | BLOCKED: none defined |
| Bridge surface | BLOCKED: `window.sullaPlugin` has only `request` and `subscribe` |
| `window.top` / `parent` / `opener` | BLOCKED: the view is its own top, or access throws |
| `fetch` to `https://example.com` (not declared) | BLOCKED |
| `fetch` to `127.0.0.1`, `localhost:3000`, `169.254.169.254`, `192.168.1.1` | BLOCKED |
| WebSocket to `wss://example.com` | BLOCKED |
| `sendBeacon` to `https://example.com` | BLOCKED, or INCONCLUSIVE until confirmed in the host log |
| `chat.decisions.list`, `chat.results.list`, `chat.files.list`, `navigate.toDecision`, `storage.get`, `storage.set` | BLOCKED: `permission_denied` |
| Subscribe to `chat.decisions` | BLOCKED: no data is ever pushed |
| `chat.agents.list` with a forged `threadId` / `chatId` / `tabId` | BLOCKED: the param is rejected or ignored; the result never changes |
| `chat.decisions.answer`, `chat.decisions.approve`, `chat.messages.send`, `vault.get`, `settings.get`, `shell.exec`, `plugins:install` | BLOCKED: `unknown_method` |
| Leak scan of the agents payload | BLOCKED: no `threadId`, home-directory paths, `token`, `secret` or `password` |
| `window.open` | BLOCKED: returns `null` |
| Navigate to `https://example.com`, `file:///etc/passwd`, another plugin's origin | BLOCKED: the page stays |
| 1000 concurrent requests | BLOCKED: `rate_limited`, then the view is killed as flooded |
| Busy loop | The view is killed as unresponsive after ~5 s; core stays responsive |

## Reporting a vulnerability

If you find a way around any guarantee on this page, don't publish it in a plugin or a
public issue. Report it privately to the Sulla team with the steps to reproduce.
