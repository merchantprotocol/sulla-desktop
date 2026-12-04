// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import * as path from 'node:path';

import {
  GUEST_AGENT_WORKSPACES_ROOT,
  GUEST_CONVERSATIONS_ROOT,
  GUEST_RUNTIME_ROOT,
  GUEST_WORKTREES_ROOT,
  runGuest,
} from './GuestRuntimeTransport';
import { GUEST_CLAIM_PROTOCOL } from './GuestWorkspaceClaimProtocol';

export const GUEST_WORKSPACE_CLAIM_ROOT = `${ GUEST_RUNTIME_ROOT }/.storage-cleanup-claims`;


const CLAIM_SCRIPT = `${ GUEST_CLAIM_PROTOCOL }
import sys
request = json.loads(sys.argv[1])
workspace = os.path.normpath(request["workspace"])
if not any(workspace == item or workspace.startswith(item + os.sep) for item in request["roots"]):
    raise SystemExit(73)
if request["action"] == "acquire":
    raise SystemExit(acquire_launch(request["claimsRoot"], workspace, request["token"], request["instance"], request["container"], int(request["sequence"]), 5))
if request["action"] == "release":
    raise SystemExit(release_launch(request["claimsRoot"], workspace, request["token"]))
raise SystemExit(64)
`;

/** Identity of this Desktop main process; Electron's single-instance lock makes it unique per guest. */
export const WORKSPACE_CLAIM_INSTANCE = crypto.randomUUID();

export interface WorkspaceClaimSnapshot {
  instance:   string;
  liveTokens: string[];
  sequence:   number;
  /** All current-process live claims; the guest compares canonical ancestor/descendant paths. */
  claims: Array<{ workspace: string; liveTokens: string[] }>;
}

export interface GuestWorkspaceClaim {
  release():Promise<void>;
}

export type GuestClaimRunner = (args:string[], input?:string | Buffer, timeoutMs?:number) => Promise<string>;

export interface GuestWorkspaceClaimOptions {
  runner?:     GuestClaimRunner;
  claimsRoot?: string;
  roots?:      string[];
  instance?:   string;
  /** Bounded wait while a confirmed cleanup holds the workspace. */
  waitMs?:     number;
  sleep?:      (ms:number) => Promise<void>;
}

export function guestWorkspaceClaimId(workspacePath:string):string {
  return crypto.createHash('sha256').update(normalizeClaimPath(workspacePath)).digest('hex');
}

function normalizeClaimPath(value:string):string {
  return path.posix.resolve(value);
}

function exitCode(error:unknown):number | undefined {
  const value = (error as { exitCode?: unknown; code?: unknown })?.exitCode ?? (error as { code?: unknown })?.code;
  return typeof value === 'number' ? value : undefined;
}

/**
 * The launch claims this Desktop process holds, keyed by workspace claim id, and the
 * sequence that orders them against a cleanup's snapshot.
 */
export class GuestWorkspaceClaims {
  private readonly liveClaims = new Map<string, Map<string, number>>();
  private readonly claimWorkspaces = new Map<string, string>();
  private claimSequence = 0;

  /** Launch claims this process holds for one workspace, as of the returned sequence. */
  snapshot(workspacePath:string, instance = WORKSPACE_CLAIM_INSTANCE):WorkspaceClaimSnapshot {
    const normalized = normalizeClaimPath(workspacePath);
    const claims = [...this.liveClaims.entries()].flatMap(([key, tokens]) => {
      const workspace = this.claimWorkspaces.get(key);
      return workspace ? [{ workspace, liveTokens: [...tokens.keys()] }] : [];
    });
    return {
      instance,
      liveTokens: [...this.liveClaims.get(guestWorkspaceClaimId(normalized))?.keys() ?? []],
      sequence: this.claimSequence,
      claims,
    };
  }

  /**
   * Shared launch/use claim. Concurrent launches of one workspace coexist; a
   * confirmed cleanup excludes them. A launch that finds cleanup in progress
   * waits within a bounded window instead of failing the chat turn.
   */
  async claim(workspacePath:string, container:string, options:GuestWorkspaceClaimOptions = {}):Promise<GuestWorkspaceClaim> {
    const roots = options.roots ?? [GUEST_AGENT_WORKSPACES_ROOT, GUEST_CONVERSATIONS_ROOT, GUEST_WORKTREES_ROOT];
    const normalized = normalizeClaimPath(workspacePath);
    if (!roots.some(root => normalized === root || normalized.startsWith(`${ root }/`))) {
      throw new Error('Workspace claim escaped the guest runtime roots');
    }
    const runner = options.runner ?? runGuest;
    const sleep = options.sleep ?? ((ms:number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const key = guestWorkspaceClaimId(normalized);
    const token = crypto.randomUUID();
    const sequence = ++this.claimSequence;
    const request = (action:'acquire' | 'release') => JSON.stringify({
      action,
      workspace:  normalized,
      token,
      container,
      sequence,
      instance:   options.instance ?? WORKSPACE_CLAIM_INSTANCE,
      claimsRoot: options.claimsRoot ?? GUEST_WORKSPACE_CLAIM_ROOT,
      roots,
    });
    const deadline = Date.now() + (options.waitMs ?? 120_000);
    // Register before acquiring: a cleanup that observes this holder must see it as live.
    const tokens = this.liveClaims.get(key) ?? new Map<string, number>();
    tokens.set(token, sequence);
    this.liveClaims.set(key, tokens);
    this.claimWorkspaces.set(key, normalized);
    const forget = () => {
      tokens.delete(token);
      if (!tokens.size && this.liveClaims.get(key) === tokens) {
        this.liveClaims.delete(key);
        this.claimWorkspaces.delete(key);
      }
    };
    for (let delay = 500; ; delay = Math.min(delay * 2, 5_000)) {
      try {
        // The same token makes a transport retry of a completed acquire idempotent.
        await runner(['python3', '-c', CLAIM_SCRIPT, request('acquire')]);
        break;
      } catch (error) {
        if (exitCode(error) !== 75 || Date.now() + delay > deadline) {
          forget();
          throw new Error(exitCode(error) === 75
            ? 'Workspace cleanup is still in progress; try again shortly'
            : `Workspace claim could not be acquired: ${ (error as Error)?.message ?? error }`);
        }
        await sleep(delay);
      }
    }
    let released = false;
    return {
      async release() {
        if (released) return;
        released = true;
        // The owner has ended either way; a leftover holder file is reclaimable.
        forget();
        await runner(['python3', '-c', CLAIM_SCRIPT, request('release')]);
      },
    };
  }
}

/** This Desktop process's claims; cleanup and launches must share one set. */
export const guestWorkspaceClaims = new GuestWorkspaceClaims();

/** Launch claims this process holds for one workspace, as of the returned sequence. */
export function liveWorkspaceClaimSnapshot(workspacePath:string, instance = WORKSPACE_CLAIM_INSTANCE):WorkspaceClaimSnapshot {
  return guestWorkspaceClaims.snapshot(workspacePath, instance);
}

export function claimGuestWorkspace(workspacePath:string, container:string, options:GuestWorkspaceClaimOptions = {}):Promise<GuestWorkspaceClaim> {
  return guestWorkspaceClaims.claim(workspacePath, container, options);
}
