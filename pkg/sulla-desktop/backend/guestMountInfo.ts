// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Portable guest mount probing for the Files propagation anchor.
 *
 * The Alpine guest does not reliably ship util-linux `findmnt`, so mount facts
 * come from `/proc/self/mountinfo` (always present, kernel format) and are
 * parsed here. See
 * https://www.kernel.org/doc/html/latest/filesystems/proc.html (3.5 mountinfo).
 */
import type { VMExecutor } from '@pkg/backend/backend';

/** Stable shared anchor; the replaceable FUSE mount lives one level below it. */
export const SULLA_FILES_GUEST_PARENT_PATH = '/mnt/sulla';
export const SULLA_FILES_GUEST_MOUNT_PATH = `${ SULLA_FILES_GUEST_PARENT_PATH }/files`;
export const SULLA_FILES_GUEST_LEGACY_PATH = '/mnt/sulla-files';
export const SULLA_FILES_GUEST_CONTAINER_BIND = `${ SULLA_FILES_GUEST_PARENT_PATH }:${ SULLA_FILES_GUEST_PARENT_PATH }:rslave`;
export const SULLA_FILES_GUEST_FUSE_BIND = `${ SULLA_FILES_GUEST_PARENT_PATH }:${ SULLA_FILES_GUEST_PARENT_PATH }:rshared`;
export const SULLA_FILES_GUEST_RUNTIME_ROOT = '/var/lib/sulla/files-fuse';

/** Build the container bind list when the shared Files anchor is prepared. */
export function filesGuestBindsForAnchor(available: boolean): string[] {
  return available ? [SULLA_FILES_GUEST_CONTAINER_BIND] : [];
}

export interface MountInfoEntry {
  mountId:        number;
  parentId:       number;
  /** Path of the mounted directory inside its filesystem (bind roots differ from "/"). */
  root:           string;
  mountPoint:     string;
  mountOptions:   string;
  optionalFields: string[];
  fsType:         string;
  source:         string;
  superOptions:   string;
}

export type FilesAnchorState = 'not-mounted' | 'anchor' | 'adapter' | 'unexpected';

export interface FilesAnchorClassification {
  state:  FilesAnchorState;
  /** The topmost (visible) entry at the path, when one exists. */
  entry?: MountInfoEntry;
}

/** Decode the kernel's octal escapes (\040 space, \011 tab, \012 newline, \134 backslash). */
function unescapeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** Parse /proc/<pid>/mountinfo text. Malformed lines are skipped. */
export function parseMountInfo(text: string): MountInfoEntry[] {
  const entries: MountInfoEntry[] = [];

  for (const line of (text ?? '').split('\n')) {
    const fields = line.trim().split(/\s+/);
    const separator = fields.indexOf('-', 6);

    // 6 fixed fields, optional fields, '-', then fstype, source, super options.
    if (separator < 6 || fields.length < separator + 3) continue;
    const mountId = Number(fields[0]);
    const parentId = Number(fields[1]);

    if (!Number.isInteger(mountId) || !Number.isInteger(parentId) || !/^\d+:\d+$/.test(fields[2])) continue;
    entries.push({
      mountId,
      parentId,
      root:           unescapeMountField(fields[3]),
      mountPoint:     unescapeMountField(fields[4]),
      mountOptions:   fields[5],
      optionalFields: fields.slice(6, separator),
      fsType:         fields[separator + 1],
      source:         unescapeMountField(fields[separator + 2]),
      superOptions:   fields[separator + 3] ?? '',
    });
  }

  return entries;
}

/** The `shared:N` peer group id of a mount, or undefined when it is private. */
export function peerGroupOf(entry?: MountInfoEntry): number | undefined {
  const field = entry?.optionalFields.find(candidate => candidate.startsWith('shared:'));
  if (!field) return undefined;
  const id = Number(field.slice('shared:'.length));

  return Number.isInteger(id) ? id : undefined;
}

/**
 * True when the anchor at `path` is in the same peer group as its parent mount. A self-bind
 * joins the parent's group, so `--make-rshared` on it is a no-op and FUSE mounts under the
 * anchor also propagate onto the parent's hidden lower dentry (the duplicate layer). The fix
 * is a fresh peer group. Once the anchor has its own `shared:N`, this returns false and the
 * re-peer is skipped.
 */
export function anchorSharesParentPeerGroup(entries: MountInfoEntry[], path: string = SULLA_FILES_GUEST_PARENT_PATH): boolean {
  const anchor = entries.filter(candidate => candidate.mountPoint === path).pop();
  if (!anchor) return false;
  const parent = entries.find(candidate => candidate.mountId === anchor.parentId);
  const anchorGroup = peerGroupOf(anchor);

  return anchorGroup !== undefined && anchorGroup === peerGroupOf(parent);
}

function normalizeMountPath(path: string): string {
  const normalized = path.replace(/\/+/g, '/').replace(/\/$/, '');

  return normalized || '/';
}

function joinMountRoot(root: string, relativePath: string): string {
  const joined = `${ normalizeMountPath(root) }/${ relativePath }`.replace(/\/+/g, '/');

  return normalizeMountPath(joined);
}

function expectedSelfBindRoot(entries: MountInfoEntry[], entry: MountInfoEntry, path: string): string | undefined {
  const candidates = entries.filter((candidate) => {
    if (candidate.mountId === entry.mountId) return false;
    const mountPoint = normalizeMountPath(candidate.mountPoint);

    // The root mount `/` contains every absolute path.
    return path === mountPoint || path.startsWith(mountPoint === '/' ? '/' : `${ mountPoint }/`);
  });
  const parent = candidates.find(candidate => candidate.mountId === entry.parentId) ??
    candidates.sort((a, b) => normalizeMountPath(b.mountPoint).length - normalizeMountPath(a.mountPoint).length)[0];

  if (!parent) return undefined;
  const relativePath = normalizeMountPath(path).slice(normalizeMountPath(parent.mountPoint).length).replace(/^\//, '');

  return joinMountRoot(parent.root, relativePath);
}

/**
 * Classify what is visible at `path`. mountinfo lists mounts in mount order, so
 * the last entry for a mount point is the topmost one.
 */
export function classifyFilesAnchor(entries: MountInfoEntry[], path: string = SULLA_FILES_GUEST_MOUNT_PATH): FilesAnchorClassification {
  const entry = entries.filter(candidate => candidate.mountPoint === path).pop();

  if (!entry) return { state: 'not-mounted' };
  // The adapter's mount shows as plain `fuse` (no subtype) in /proc/self/mountinfo
  // on the VM kernel; accept the subtype form too.
  if ((entry.fsType === 'fuse' || entry.fsType === 'fuse.sulla-files') && entry.source === 'sulla-files') return { state: 'adapter', entry };
  // Our own anchor: a non-FUSE bind of the directory onto itself. Any other
  // FUSE filesystem (fuse, fuse.*, fuseblk) is never reused.
  if (!entry.fsType.startsWith('fuse') &&
      (normalizeMountPath(entry.root) === expectedSelfBindRoot(entries, entry, path) || entry.root.endsWith('/sulla-files'))) {
    return { state: 'anchor', entry };
  }

  return { state: 'unexpected', entry };
}

export function describeMountEntry(entry?: MountInfoEntry): string {
  return entry ? `${ entry.fsType } ${ entry.source }[${ entry.root }]` : 'none';
}

type GuestExec = Pick<VMExecutor, 'execCommand'>;

/**
 * Logs the "anchor shares the /mnt peer group" warning once per owner. The VM backend holds one
 * for its lifetime, so the warning logs once per VM session; callers without one warn every time.
 */
export class FilesAnchorPeerGroupNotice {
  private warned = false;

  warnOnce(message: string): void {
    if (this.warned) return;
    this.warned = true;
    console.warn(message);
  }
}

/** Read and classify the guest Files path. Throws when mountinfo cannot be read. */
export async function probeFilesAnchor(exec: GuestExec, path: string = SULLA_FILES_GUEST_MOUNT_PATH): Promise<FilesAnchorClassification> {
  const text = await exec.execCommand({ root: true, capture: true }, 'cat', '/proc/self/mountinfo');
  const entries = parseMountInfo(text);

  if (entries.length === 0) throw new Error('/proc/self/mountinfo returned no mount entries');

  return classifyFilesAnchor(entries, path);
}

/**
 * Ensure the stable parent is shared and the replaceable FUSE mount is below it.
 */
export async function prepareSullaFilesGuestAnchor(
  exec: GuestExec, path:string = SULLA_FILES_GUEST_MOUNT_PATH, notice: FilesAnchorPeerGroupNotice = new FilesAnchorPeerGroupNotice(),
): Promise<'anchor' | 'adapter'> {

  await exec.execCommand({ root: true }, 'install', '-d', '-m', '0700', SULLA_FILES_GUEST_RUNTIME_ROOT);
  await exec.execCommand({ root: true }, 'install', '-d', '-m', '0755', SULLA_FILES_GUEST_PARENT_PATH);
  await exec.execCommand({ root: true }, 'install', '-d', '-m', '0755', path);
  // Upgrade from the former mount-on-anchor layout. Detach only our known
  // FUSE mount and its known bind anchor; never cover an unrelated mount.
  const legacyEntries = parseMountInfo(await exec.execCommand({ root: true, capture: true }, 'cat', '/proc/self/mountinfo'));
  let legacy = classifyFilesAnchor(legacyEntries, SULLA_FILES_GUEST_LEGACY_PATH);
  if (legacy.state === 'adapter') {
    await drainFilesAdapterLayers(exec, SULLA_FILES_GUEST_LEGACY_PATH);
    legacy = classifyFilesAnchor(parseMountInfo(await exec.execCommand({ root: true, capture: true }, 'cat', '/proc/self/mountinfo')), SULLA_FILES_GUEST_LEGACY_PATH);
  }
  if (legacy.state === 'unexpected') throw new Error(`Refusing unexpected legacy Files mount (${ describeMountEntry(legacy.entry) })`);
  if (legacy.state === 'anchor') await exec.execCommand({ root: true, expectFailure: true }, 'umount', SULLA_FILES_GUEST_LEGACY_PATH);
  // Preserve the public VM path for existing callers. Refuse nonempty or
  // unexpected paths rather than hiding user data behind a compatibility link.
  await exec.execCommand({ root: true }, 'sh', '-c', 'if [ -L "$1" ]; then [ "$(readlink "$1")" = "$2" ] || exit 1; elif [ -e "$1" ]; then [ -d "$1" ] && [ -z "$(ls -A "$1")" ] || exit 1; rmdir "$1"; fi; [ -L "$1" ] || ln -s "$2" "$1"', 'sh', SULLA_FILES_GUEST_LEGACY_PATH, path);
  let parent = await probeFilesAnchor(exec, SULLA_FILES_GUEST_PARENT_PATH);
  let justBound = false;
  if (parent.state === 'not-mounted') {
    await exec.execCommand({ root: true }, 'mount', '--bind', SULLA_FILES_GUEST_PARENT_PATH, SULLA_FILES_GUEST_PARENT_PATH);
    justBound = true;
    parent = await probeFilesAnchor(exec, SULLA_FILES_GUEST_PARENT_PATH);
  }
  if (parent.state !== 'anchor') throw new Error(`Refusing to reuse unexpected Files parent mount (${ describeMountEntry(parent.entry) })`);
  // Re-peer ONLY an anchor that this call just self-bound (it joined /mnt's peer group on bind).
  // Never re-peer a live anchor: a running adapter's bind stays in the old group, so moving the
  // anchor to a new group would make later FUSE mounts miss it. An anchor that already exists in
  // its parent's group (VM booted by an older Desktop) keeps that group until the next VM boot.
  if (justBound) {
    await exec.execCommand({ root: true }, 'mount', '--make-private', SULLA_FILES_GUEST_PARENT_PATH);
  } else {
    const mountInfo = parseMountInfo(await exec.execCommand({ root: true, capture: true }, 'cat', '/proc/self/mountinfo'));
    if (anchorSharesParentPeerGroup(mountInfo, SULLA_FILES_GUEST_PARENT_PATH)) {
      notice.warnOnce(`[files] ${ SULLA_FILES_GUEST_PARENT_PATH } shares the /mnt peer group; the duplicate FUSE layer will clear on the next VM boot`);
    }
  }
  await exec.execCommand({ root: true }, 'mount', '--make-rshared', SULLA_FILES_GUEST_PARENT_PATH);
  const probe = await probeFilesAnchor(exec, path);
  if (probe.state === 'unexpected') {
    throw new Error(`Refusing to reuse unexpected Files propagation mount (${ describeMountEntry(probe.entry) })`);
  }
  // A surviving adapter sits above the owned anchor. The mount manager drains
  // it before the new generation and then validates the revealed anchor.
  // A bare directory under the shared parent is ready for the FUSE adapter.
  return probe.state === 'adapter' ? 'adapter' : 'anchor';
}

/**
 * prepareSullaFilesGuestAnchor, but a dead FUSE adapter left on `path` cannot wedge it.
 *
 * When Files is replaced (an update, a recreate) its adapter loses its backend and the mount
 * it left behind answers every request with an I/O error, so `install -d` on the path fails.
 * The anchor could then never be prepared, the stale adapter was never detached (that only
 * happens once the anchor exists), and the mount manager's recovery retried forever.
 * On failure, detach any adapter layers stacked on the path and retry once. Anything that is
 * not our adapter (an unexpected mount) is still refused with the original error.
 */
export async function prepareSullaFilesGuestAnchorDraining(
  exec: GuestExec, path:string = SULLA_FILES_GUEST_MOUNT_PATH, notice: FilesAnchorPeerGroupNotice = new FilesAnchorPeerGroupNotice(),
): Promise<{ state: 'anchor' | 'adapter'; drained: number }> {
  try {
    return { state: await prepareSullaFilesGuestAnchor(exec, path, notice), drained: 0 };
  } catch (error) {
    const drained = await drainFilesAdapterLayers(exec, path).catch(() => 0);

    if (drained === 0) throw error;

    return { state: await prepareSullaFilesGuestAnchor(exec, path, notice), drained };
  }
}

/** True when `path` can be listed. A dead or snapshot-less FUSE adapter fails with ENOENT/ENOTCONN here. */
export async function isGuestPathUsable(exec: GuestExec, path: string, timeoutSeconds?: number): Promise<boolean> {
  try {
    // A hung FUSE daemon blocks ls indefinitely; a bounded probe reports it as unusable.
    const command = timeoutSeconds ? ['timeout', String(timeoutSeconds), 'ls', '-A', path] : ['ls', '-A', path];
    await exec.execCommand({ root: true, expectFailure: true }, ...command);

    return true;
  } catch {
    return false;
  }
}

/**
 * Detach every stacked Files FUSE adapter layer at `path`, topmost first, so the owned
 * anchor underneath is visible again. A dead adapter often refuses a normal unmount, so
 * fall back to a lazy detach. Returns how many layers were detached.
 */
export async function drainFilesAdapterLayers(exec: GuestExec, path: string, maxLayers = 8): Promise<number> {
  const topIsAdapter = async(): Promise<boolean> => {
    const entries = parseMountInfo(await exec.execCommand({ root: true, capture: true }, 'cat', '/proc/self/mountinfo'));

    return classifyFilesAnchor(entries, path).state === 'adapter';
  };
  let drained = 0;

  while (drained < maxLayers && await topIsAdapter()) {
    await exec.execCommand({ root: true, expectFailure: true }, 'umount', path).catch(() => undefined);
    if (await topIsAdapter()) await exec.execCommand({ root: true, expectFailure: true }, 'umount', '-l', path).catch(() => undefined);
    drained++;
  }

  if (await topIsAdapter()) throw new Error(`Refusing to continue with more than ${ maxLayers } stacked Files adapter mounts at ${ path }`);

  return drained;
}
