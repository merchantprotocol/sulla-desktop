# Sulla Tailscale · Contract v1 (DRAFT 2026-12-30 3:25 PM PT, Epic C)

Epic C ships Tailscale inside Sulla Desktop and gives everything else one main-process API for it. **Epic A** (Mac-to-Mac link) and **Remote Access** (Seth's PWA) only call this API. Code: `pkg/sulla-desktop/main/tailscale/**` on `epic/sulla-tailscale-built-in` (PR into `main`). Changes after freeze: additive v1.x only, logged here with a date.

## How it runs (decided)
- Sulla bundles the open-source `tailscaled` + `tailscale` CLI (BSD-3, pinned version, darwin arm64 + x64, signed and notarized with the app, notices in the app's licenses).
- Sulla runs its own `tailscaled` as a normal user process in **userspace-networking** mode (`--tun=userspace-networking`), with its own state dir (`<userData>/tailscale/`), its own socket and a random UDP port. No system extension, no admin prompt, no kernel or route changes, no VPN icon.
- Because userspace mode doesn't change the Mac's routing table, **outbound** traffic to tailnet peers goes through a loopback SOCKS5/HTTP proxy that Sulla's tailscaled opens. Callers never build that themselves: use `dial`/`agentFor` below.
- The SOCKS5 and HTTP proxy ports have no authentication: any local process can use them. Remote Access and Epic A must check pairing on every request and must never trust tailnet origin alone.
- **Coexistence (C3):** if the Tailscale app is already running and signed in on this Mac, Sulla uses it (`mode: 'system'`) and does not start its own daemon. Otherwise Sulla uses the built-in one (`mode: 'built-in'`). The user can force built-in in Settings. Both can run at once without breaking each other.

## Where to get it
Main process only: `SullaTailscale.instance()`. Renderer code uses IPC (`tailscale:status`, `tailscale:login`, `tailscale:logout`, `tailscale:set-enabled`, event `tailscale:status-changed`).

## Bundled macOS binaries and compatibility
- The pinned upstream source is Tailscale `v1.106.8` at commit `0b1472be1ee128b85c6214f3076941d7ac5f877e`; the pinned Go toolchain is `1.27.4`. `packaging/tailscale-version.json` is the single update point for the tag, full commit SHA, toolchain, and exact Go module/go.mod sums.
- Each signed macOS package builds its matching target (`darwin/arm64` or `darwin/amd64`) with `GOWORK=off`, `CGO_ENABLED=0`, `-trimpath`, and Tailscale's `longStamp`/`shortStamp` linker fields. The default feature set is kept; `--extra-small` and `--min` are not used.
- In the installed app, the CLI and daemon are `Contents/Resources/resources/darwin/tailscale/tailscale` and `Contents/Resources/resources/darwin/tailscale/tailscaled`. Each architecture-specific app contains only its own pair. The same folder contains the BSD-3 `LICENSE`, `NOTICE`, and `CHECKSUMS.json` with Go checksum-database module sums, pre-sign binary SHA-256/size entries under `preSignBinaries`, and the license SHA-256.
- `preSignBinaries` are source/staging integrity hashes calculated and checked before Electron code-signs the Mach-O files; they intentionally do not match the signed binaries in the shipped app. Verify shipped binaries with `codesign --verify --strict` (and the app with `codesign --verify --deep --strict`); use the module sums to verify the pinned source against the public Go checksum database.
- Both Mach-O files are signed with the hardened runtime and an empty, per-binary entitlements plist before electron-builder seals the app. The build and package workflow reject either binary if `vtool -show-build` reports an `LC_BUILD_VERSION` minimum OS above macOS `13.0`, preserving support for the Intel iMac on macOS 13.7.8. CI then verifies each binary's signature, team, and runtime flag, plus the app's notarization ticket and Gatekeeper assessment.

## API (TypeScript, main process)
- `status(): Promise<TailnetStatus>`
  `{ mode: 'built-in'|'system'|'off', enabled, backendState: 'NoState'|'NeedsLogin'|'NeedsMachineAuth'|'Starting'|'Running'|'Stopped', loggedIn, authUrl: string|null, self: { nodeId, hostName, dnsName, ips: string[] } | null, tailnetName: string|null, userLogin: string|null, httpsCertsEnabled, version }`
- `setEnabled(on: boolean)`: on starts the daemon (built-in mode) and brings the node up; off logs nothing out, stops the daemon, nothing left listening.
- `startLogin(): Promise<{ authUrl }>`: returns the tailscale.com login URL for Settings to show as a link or QR. Resolves `status().loggedIn === true` once Jonathon finishes in the browser (event fires). Node hostname = this Mac's name.
- `logout()`: logs out only the built-in node, disables Sulla's Tailscale use, wipes Sulla's built-in state, and stops its daemon (C6). When Sulla is using the system Tailscale app, this never logs out the system app; it only stops Sulla's use of that backend.
- `peers(): Promise<TailnetPeer[]>`: every other node on the tailnet.
  `TailnetPeer { nodeId, hostName, dnsName, ips: string[], os, online, lastSeen: string|null, userLogin, isSulla?: boolean }`
  Epic A filters this down to *paired* Macs; this API does not know about pairing.
- `dial(host: string, port: number, { timeoutMs? }): Promise<net.Socket>`: TCP to a tailnet host (100.x IP or MagicDNS name) over whichever mode is active.
- `agentFor(url: string): Promise<http.Agent | https.Agent>`: agent to pass to Node `http(s).request` so a request to `https://<peer>.<tailnet>.ts.net:<port>` reaches the peer's Remote Access (Tailscale Serve) endpoint. Throws `TailscaleError('not_enabled')` when no live Tailscale route exists; it never signals callers to fall back to the normal network.
- `dispatcherFor(url: string): Promise<undici.Dispatcher>`: an Undici dispatcher for a tailnet peer, with TCP connections routed through `dial()` and HTTPS SNI set to the peer's MagicDNS name.
- `cli(): { binary: string, baseArgs: string[] } | null`: how to call the matching `tailscale` CLI (built-in adds `--socket=...`). Used by `TailscaleServeService`; system CLI stays the fallback.
- `on(listener)`: events `status-changed`, `peers-changed`.
- Errors: `TailscaleError.code` = `not_enabled | needs_login | daemon_failed | peer_unreachable | timeout`.

## Guarantees
1. Login state survives app restart and reboot (built-in state dir persists until `logout()`).
2. Off or signed out = no Sulla tailscaled process, no listening socket or proxy port.
3. No auth keys or secrets are stored outside Tailscale's own state dir; nothing is logged with tokens.
4. Remote Access (Tailscale Serve HTTPS for the PWA) works in both modes.
5. Funnel / any public exposure is never turned on by this API.

## Not in this API
Pairing, peer auth, the link and its routes (Epic A). Visible Settings UI for sign-in is built after the PO approves the frame.
