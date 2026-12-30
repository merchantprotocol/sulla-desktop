# Releasing Sulla Desktop

Release zips are about 2.9 GB each, over GitHub's 2 GiB limit per release
asset. So the zips and the update feed live in the Cloudflare R2 bucket
`sulla-desktop-releases`, served publicly at **https://releases.sulladesktop.com**.
GitHub Releases still carry the tag and the release notes, but no zips.

## Bucket layout

| Key | Cache-Control | What |
|---|---|---|
| `releases/v<version>/Sulla-Desktop-<version>-<arch>-mac.zip` | `public, max-age=31536000, immutable` | Signed, notarized app zip. `<arch>` is `x64` or `arm64`. |
| `releases/v<version>/Sulla-Desktop-<version>-<arch>-mac.zip.blockmap` | immutable | Block map for electron-updater's differential download. |
| `releases/v<version>/latest.json` | `public, max-age=300` | Manifest for this version (see below). |
| `releases/v<version>/latest-mac.yml` | `public, max-age=300` | electron-updater feed for this version, without release notes. |
| `releases/v<version>/nightly-mac.yml` | `public, max-age=300` | Nightly-named feed for prerelease apps that derive their feed filename from `-nightly`. |
| `channels/latest/latest.json` | `no-cache` | Manifest of the current release. The website and installers read this. |
| `channels/latest/latest-mac.yml` | `no-cache` | The update feed the app reads. |
| `channels/nightly/{latest.json,latest-mac.yml,nightly-mac.yml}` | `no-cache` | Rolling nightly channel files. |

A versioned zip URL never changes content. The upload refuses to overwrite one
with different bytes (it compares sha512 first), so to fix a bad build, bump the
version. The big zips are never copied: the channel files point at the
versioned zips with absolute URLs.

`latest.json`:

```json
{
  "schema": 1,
  "version": "1.7.0",
  "tag": "v1.7.0",
  "releaseDate": "2026-10-26T12:00:00.000Z",
  "notesUrl": "https://github.com/merchantprotocol/sulla-desktop/releases/tag/v1.7.0",
  "files": {
    "x64":   { "name": "Sulla-Desktop-1.7.0-x64-mac.zip",   "url": "https://releases.sulladesktop.com/releases/v1.7.0/Sulla-Desktop-1.7.0-x64-mac.zip",   "size": 0, "sha512": "<base64>", "sha256": "<hex>" },
    "arm64": { "name": "Sulla-Desktop-1.7.0-arm64-mac.zip", "url": "https://releases.sulladesktop.com/releases/v1.7.0/Sulla-Desktop-1.7.0-arm64-mac.zip", "size": 0, "sha512": "<base64>", "sha256": "<hex>" }
  }
}
```

For a stable "download the latest" link, read
`https://releases.sulladesktop.com/channels/latest/latest.json` and use
`files.arm64.url` (Apple Silicon) or `files.x64.url` (Intel).

## How a release goes out

1. **Tag.** Push a `v<version>` tag. The Package workflow
   (`.github/workflows/package.yaml`) builds, signs, notarizes and verifies one
   zip per architecture, exactly as before.
2. **Upload.** Its `release` job uploads every zip and block map to
   `releases/v<version>/` with `scripts/release/publish-to-releases.mjs`, then
   hashes the zips, checks each one is publicly reachable with the right size,
   and uploads `releases/v<version>/latest.json` and `latest-mac.yml`.
3. **Draft.** It creates a draft GitHub Release with generated notes and
   download links. No zips are attached.
4. **Publish automatically.** Only after the matrix package job and release-file
   upload/manifest verification succeed, the final Package job publishes the
   draft. Version tags containing a hyphen (for example `v1.8.0-rc.1` or
   `v1.8.0-nightly.1`) are marked as prereleases; they never update the stable
   channel. Stable releases dispatch Update feed and npx publish explicitly,
   because a release published with `GITHUB_TOKEN` does not emit another
   workflow-triggering release event.
5. **Promote.** Update feed reads the already verified
   `releases/v<version>/latest.json`, checks every zip again, adds the GitHub
   release notes, refuses to replace a newer version, and writes
   `channels/latest/latest.json` followed by `channels/latest/latest-mac.yml`.
   It then fetches the live channel and downloads every advertised zip to
   recompute and compare its sha512. The feed goes last, so clients never see a
   feed pointing at a missing or corrupt file. The workflow dispatch skips
   rehashing by default for this automated path; manually dispatched runs retain
   the `rehash` option for rebuilding a missing or incorrect manifest.

A failed package leg, upload, or verification prevents the final publish job
from running. Re-running the workflow is safe: publishing an already published
release is idempotent, and feed promotion accepts the same version without
replacing a newer one. Until the final publish job succeeds, nothing users see
changes. Installed apps pick the new version up
on their next check (every 6 hours, or **Check for updates**).

## Automatic nightly

Package runs on a schedule (`17 10 * * *` UTC) from the tip of `main`. It
stages a signed build as `<next patch>-nightly.<YYYYMMDD>.<run number>` (for
example `1.8.3-nightly.20261224.812`) and leaves a `nightly-promotion`
artifact. When that run succeeds, Update feed starts on its own
(`workflow_run`), checks the artifact's commit matches the run, refuses an older
version, and promotes the build to `channels/nightly/`.

Update feed is the only writer to `channels/nightly/`; Package no longer has a
direct `nightly` publish option. Before writing, it snapshots the live
`latest.json`, `latest-mac.yml` and `nightly-mac.yml`. If any write or the
final hash verification fails (or the job is cancelled), it restores every
snapshot file, retrying each, and byte-compares the live copies. To drill the
rollback, dispatch Update feed with `fail_after_first_write=true`; the run
fails on purpose after the first write and the channel must end up unchanged.

Manual nightlies and RCs below can be staged independently. Automatic nightlies
use the run number, so a same-day manual nightly needs a higher last number or
the next day's date to pass the version check.

## Manual staged prerelease: nightly or release candidate

Nightlies and release candidates can be uploaded to their immutable version
folder without moving either public channel. The Package workflow's
`nightly_version` input accepts `X.Y.Z-nightly.YYYYMMDD.N` or `X.Y.Z-rc.N`;
the input name is retained for compatibility. A pinned test Mac then checks and
installs that exact version through the same app updater used in production.
Promotion to `channels/nightly/` is optional and should happen only after the
test Mac has relaunched successfully; staging itself never writes `channels/`.

1. **Stage the signed build.** Choose a fresh nightly or RC version and dispatch
   the Package workflow from `main`. `nightly_version` is required, and the
   build must target both Mac architectures. For the first 1.9.0 release
   candidate:

   ```bash
   VERSION=1.9.0-rc.1
   gh workflow run package.yaml --ref main \
     -f publish_channel=nightly-staged \
     -f arch=all \
     -f nightly_version="$VERSION"
   ```

   Staged files are under
   `https://releases.sulladesktop.com/releases/v${VERSION}/`, including
   `latest.json`, `latest-mac.yml`, `nightly-mac.yml`, the signed Mac zips and
   their blockmaps. The staged feed is
   `https://releases.sulladesktop.com/releases/v${VERSION}/latest-mac.yml`.
   The workflow passes the release freeze, signing, notarization and public
   artifact verification gates, but does not write anything under `channels/`.
   The staged versioned manifest/feeds, signed zips and blockmaps are the only
   release artifacts written by this dispatch; it does not update
   `channels/latest/`.

2. **Pin the test Mac to the staged version.** Quit Sulla Desktop first. On
   macOS, the state file is
   `~/Library/Application Support/sulla-desktop/electron/update-channel.json`. Preserve
   its other fields and set `channel` to `nightly` plus `pinnedVersion` to the
   exact version (without the leading `v`). For example:

   ```bash
   VERSION=1.9.0-rc.1
   STATE="$HOME/Library/Application Support/sulla-desktop/electron/update-channel.json"
   python3 - "$STATE" "$VERSION" <<'PY'
   import json, os, sys
   from datetime import datetime, timezone

   path, version = sys.argv[1:]
   try:
       with open(path, encoding="utf-8") as file:
           state = json.load(file)
   except FileNotFoundError:
       state = {"version": 1, "channel": "lts", "setBy": "user"}
   state.update({"version": 1, "channel": "nightly", "pinnedVersion": version,
                 "setBy": "user", "setAt": datetime.now(timezone.utc).isoformat()})
   os.makedirs(os.path.dirname(path), exist_ok=True)
   with open(path, "w", encoding="utf-8") as file:
       json.dump(state, file, indent=2)
       file.write("\n")
   PY
   ```

   Automatic checking and downloading are controlled by
   `application.updater.enabled`; automatic installation/restart is a separate,
   default-off preference named `application.updater.autoInstall`. Before the
   test, quit Sulla Desktop and set both values to `true` in
   `~/Library/Preferences/sulla-desktop/settings.json`. This preserves all
   other settings and creates the minimal file if needed:

   ```bash
   SETTINGS="$HOME/Library/Preferences/sulla-desktop/settings.json"
   python3 - "$SETTINGS" <<'PY'
   import json, os, sys

   path = sys.argv[1]
   try:
       with open(path, encoding="utf-8") as file:
           settings = json.load(file)
   except FileNotFoundError:
       settings = {"version": 20}
   updater = settings.setdefault("application", {}).setdefault("updater", {})
   updater.update({"enabled": True, "autoInstall": True})
   os.makedirs(os.path.dirname(path), exist_ok=True)
   with open(path, "w", encoding="utf-8") as file:
       json.dump(settings, file, indent=2)
       file.write("\n")
   PY
   ```

   Then set `channel` to `nightly` and `pinnedVersion` to `$VERSION` in the
   `update-channel.json` file shown above. The app checks/downloads the
   pinned build, but waits to install until no agent graph/run, live agent job,
   readiness wait, or chat stream is active. If busy, it logs a deferred reason
   and retries every three minutes; no click is needed once the app is idle.
   A pinned nightly explicitly selects the
   versioned `nightly-mac.yml`, so it also works from a `-dev` or older
   prerelease app instead of looking for that app's derived feed name.

   After the app restarts, confirm its version is `${VERSION}` and inspect
   `~/Library/Logs/sulla-desktop/update-install.log`: the latest run should end
   with `new application opened successfully` and `installation complete`.
   In `~/sulla/logs/update.log`, confirm the previous process logged
   `[update] auto-install starting ${VERSION}`. The app's `update-channel.json`
   should have no `pendingInstall` and should show `lastUpdateResult.status` as
   `completed` with `newVersion` equal to the staged version.

3. **Optionally promote to nightly.** Only after those checks pass, dispatch
   Update feed from `main` with `channel=nightly`. This does not touch
   `channels/latest/`. `rehash=false` reuses the staged version manifest; the
   workflow accepts a missing GitHub Release and writes the channel manifest
   before both nightly feeds:

   ```bash
   VERSION=1.9.0-rc.1
   gh workflow run update-feed.yaml --ref main \
     -f tag="v${VERSION}" \
     -f channel=nightly \
     -f rehash=false
   ```

4. **Unpin the test Mac.** Quit Sulla Desktop and remove `pinnedVersion` from
   the same file. Keep `channel` as `nightly` to return to the public rolling
   nightly feed:

   ```bash
   STATE="$HOME/Library/Application Support/sulla-desktop/electron/update-channel.json"
   python3 - "$STATE" <<'PY'
   import json, sys
   from datetime import datetime, timezone

   path = sys.argv[1]
   with open(path, encoding="utf-8") as file:
       state = json.load(file)
   state.pop("pinnedVersion", None)
   state.update({"channel": "nightly", "setBy": "user",
                 "setAt": datetime.now(timezone.utc).isoformat()})
   with open(path, "w", encoding="utf-8") as file:
       json.dump(state, file, indent=2)
       file.write("\n")
   PY
   ```

### By hand

Run **Update feed** from the Actions tab with a `tag`:

- `rehash` (default on) downloads the zips from `RELEASES_BASE_URL`, recomputes
  sizes and checksums, and rewrites `releases/v<version>/latest.json` and
  `latest-mac.yml` before promoting. Use it if the manifest is missing or wrong.
- `allow_older` lets you promote an older version, to roll back the channel.
  The app never downgrades itself; this only changes what new installs and the
  website get, and stops further updates to the newer version.

### Running the scripts locally

```bash
# Unit and end-to-end tests (no network, no dependencies)
node --test 'scripts/release/test/*.test.mjs'

# Upload one file (needs the uploader URL and token in the environment)
RELEASES_UPLOAD_URL=... RELEASES_UPLOAD_TOKEN=... \
  node scripts/release/publish-to-releases.mjs <file> <key> \
    [--cache-control <value>] [--content-type <type>] [--skip-if-identical-at <public url>]

# Manifest and feed
node scripts/release/release-feed.mjs manifest --version 1.7.0 --base-url https://releases.sulladesktop.com --out latest.json Sulla-Desktop-1.7.0-*-mac.zip
node scripts/release/release-feed.mjs feed --manifest latest.json --out-dir out [--notes-file notes.md]
node scripts/release/release-feed.mjs verify --manifest latest.json
```

`publish-to-releases.mjs` sends files over 64 MiB as a multipart upload in
equal 64 MiB parts, three at a time, and smaller ones in one request. It retries
network errors, 429 and 5xx with exponential backoff, aborts a multipart upload
that fails for good, and checks the stored size equals the local size. It never
prints the token.

## Required configuration

| Name | Kind | Value |
|---|---|---|
| `RELEASES_UPLOAD_TOKEN` | secret | Bearer token of the uploader Worker |
| `RELEASES_UPLOAD_URL` | variable | URL of the uploader Worker |
| `RELEASES_BASE_URL` | variable | `https://releases.sulladesktop.com` |

Both workflows stop with a clear error if any of them is missing. The uploader
Worker, its deployment and token rotation are described in
[`infra/release-uploader/README.md`](../infra/release-uploader/README.md). It
can only write under `releases/` and `channels/`; it cannot read, list or
delete.

The signing secrets (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`) are unchanged.

## How the app finds updates

`packaging/electron-builder.yml` has a `publish` block with electron-updater's
generic provider and `url: https://releases.sulladesktop.com/channels/latest`.
electron-builder writes it into the app as `app-update.yml` (it never uploads
anything itself). That is the only place the feed location is set for packaged
builds; `dev-app-update.yml` repeats it for `yarn dev`.

electron-updater fetches `<url>/latest-mac.yml`, picks the `arm64` or `x64`
entry by the `arm64` in its URL, and downloads the zip from its absolute URL.
When the previous update's zip is cached it first tries a differential download
using the `.blockmap` files, and falls back to the full zip if that fails. The
in-app "is there an update" check (`main/update/lightweightCheck.ts`) reads the
same `latest-mac.yml`.

Apps released before this change read updates from GitHub Releases and can't
follow the feed to R2. Their users need to download the new version once; from
then on updates come from the bucket.

## Release freeze

While a file named `.release-freeze` exists on `main`, the Package workflow's
`freeze-gate` job fails every tag build and nightly before anything is built,
signed or published. Artifacts-only dispatch builds still run. Only the owner
lifts a freeze, by merging a PR that deletes `.release-freeze`.
