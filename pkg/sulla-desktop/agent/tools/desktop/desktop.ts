// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'fs';
import os from 'os';
import path from 'path';

import paths from '@pkg/utils/paths';

import { BaseTool, ToolResponse } from '../base';
import { runCommand } from '../util/CommandRunner';
import { DesktopSnapshotRegistry } from './DesktopSnapshotRegistry';
import { DesktopTargetPolicy } from './DesktopTargetPolicy';
import { toolRuntime } from '../toolRuntime';

const REF_RE = /^@[a-z0-9]+:e\d+$/;
const SESSION = 'sulla-desktop';
// agent-desktop bounds native PNGs at 64 MiB; a no-path result transports them as base64.
const INLINE_SCREENSHOT_LIMIT = 90 * 1024 * 1024;
const SCREENSHOT_WRITE_TIMEOUT_MS = 5_000;

/** Compatibility shim; policy state is owned by DesktopTargetPolicy. */
export function isBlockedDesktopTarget(value: unknown): boolean {
  return new DesktopTargetPolicy().isBlocked(value);
}

function refusal(): ToolResponse {
  return { successBoolean: false, responseString: 'Desktop control refused: this app or window is privacy-protected.' };
}

function binaryPath(): string {
  const bundled = path.join(paths.resources, 'darwin', 'agent-desktop', 'agent-desktop');
  return fs.existsSync(bundled) ? bundled : 'agent-desktop';
}

function flag(args: string[], name: string, value: unknown): void {
  if (typeof value === 'string' && value.length) args.push(name, value);
  else if (typeof value === 'number' && Number.isFinite(value)) args.push(name, String(value));
}

function bool(args: string[], name: string, value: unknown): void { if (value === true) args.push(name); }
function validateText(value: unknown, name: string, required = false): string | undefined {
  if (value == null || value === '') { if (required) throw new Error(`${ name } is required.`); return undefined; }
  if (typeof value !== 'string' || value.length > 10_000 || value.includes('\0')) throw new Error(`${ name } must be a plain string.`);
  return value;
}
function validateRef(value: unknown): string {
  if (typeof value !== 'string' || !REF_RE.test(value)) throw new Error('ref must be a qualified snapshot ref such as @s8f3k2p9:e8.');
  return value;
}
function snapshotId(ref: string): string { return ref.slice(1, ref.indexOf(':')); }
async function audit(tool: string, app: string | undefined, action: string, success: boolean, durationMs: number): Promise<void> {
  try {
    const { postgresClient } = await import('../../database/PostgresClient');
    const { DesktopAuditRepository } = await import('../../app/Repositories/DesktopAuditRepository');
    await new DesktopAuditRepository(postgresClient).insert(tool, app, action, success, durationMs);
  } catch (error) { console.warn('[desktop audit] insert failed:', error); }
}

async function runParsed(args: string[], timeoutMs: number, maxOutputChars: number): Promise<{ response?: ToolResponse; parsed?: any }> {
  const result = await runCommand(binaryPath(), ['--session', SESSION, ...args], { timeoutMs, maxOutputChars });
  if (result.exitCode === 127) return { response: { successBoolean: false, responseString: 'agent-desktop is unavailable. Install it on PATH or restore the bundled binary.' } };
  let parsed: any;
  try { parsed = JSON.parse(result.stdout); } catch { /* Never forward unstructured helper output. */ }
  if (typeof parsed?.ok !== 'boolean') {
    return { response: { successBoolean: false, responseString: 'agent-desktop returned an invalid response.' } };
  }
  return { parsed };
}

async function run(args: string[], timeoutMs = 15_000, maxOutputChars = 500_000): Promise<{ response: ToolResponse; parsed?: any }> {
  const { response, parsed } = await runParsed(args, timeoutMs, maxOutputChars);
  return { response: response ?? { successBoolean: parsed.ok, responseString: JSON.stringify(parsed) }, parsed };
}

export class DesktopWorker extends BaseTool {
  constructor(
    private readonly snapshotRegistry: DesktopSnapshotRegistry = toolRuntime.desktopSnapshotRegistry,
    private readonly targetPolicy: DesktopTargetPolicy = toolRuntime.desktopTargetPolicy,
    private readonly platform: NodeJS.Platform = process.platform,
  ) { super(); }

  private isBlocked(value: unknown): boolean { return this.targetPolicy.isBlocked(value); }

  private rememberSnapshotRefs(parsed: any, app: string, requestedWindowId?: string): void {
    if (!parsed?.ok) return;
    const serialized = JSON.stringify(parsed.data ?? {});
    const ids = new Set<string>();
    if (typeof parsed.data?.snapshot_id === 'string') ids.add(parsed.data.snapshot_id);
    for (const match of serialized.matchAll(/@([a-z0-9]+):e\d+/g)) ids.add(match[1]);
    const windowId = requestedWindowId ?? parsed.data?.window?.id ?? parsed.data?.window?.window_id;
    for (const id of ids) this.snapshotRegistry.remember(id, { app, windowId: typeof windowId === 'string' ? windowId : undefined });
  }

  private windowRows(parsed: any): any[] {
    const rows = parsed?.data?.windows ?? parsed?.data;
    return Array.isArray(rows) ? rows : [];
  }

  private async inspectTarget(app: string, windowId?: string): Promise<{ own: boolean; denied?: ToolResponse }> {
    if (this.isBlocked(app)) return { own: false, denied: refusal() };
    const namedOwn = this.targetPolicy.isOwnApp(app);
    const result = await run(['list-windows', '--app', app]);
    if (!result.parsed?.ok) return { own: true, denied: result.response };
    const windows = this.windowRows(result.parsed);
    const selected = windowId ? windows.filter(item => String(item.id ?? item.window_id) === windowId) : windows;
    if (selected.some(item => this.isBlocked(item.title) || this.isBlocked(item.app_name ?? item.app ?? item.application))) {
      return { own: false, denied: refusal() };
    }
    if (namedOwn || windows.some(item => this.targetPolicy.isOwnProcess(item))) return { own: true };
    if (windows.length > 0 && windows.every(item => Number.isInteger(item.pid))) return { own: false };

    // AX reads can target a process with no listed window. Resolve that process
    // through the helper's app inventory rather than trusting the requested alias.
    const inventory = await run(['list-apps', '--app', app]);
    const apps = inventory.parsed?.data?.apps;
    if (!inventory.parsed?.ok || inventory.parsed?.data?.complete === false
      || !Array.isArray(apps) || apps.length === 0) return { own: true };
    return { own: apps.some(item => !Number.isInteger(item.pid) || this.targetPolicy.isOwnProcess(item)) };
  }

  private async regularOrMissing(destination: string): Promise<boolean> {
    try {
      return (await fs.promises.lstat(destination)).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
  }

  private async publishScreenshot(parsed: any, out: string, canPublish: () => boolean): Promise<ToolResponse> {
    const { data: pixels, ...metadata } = parsed.data;
    const failed = { successBoolean: false, responseString: 'Desktop screenshot failed.' };
    const interrupted = () => canPublish() ? failed : refusal();
    const controller = new AbortController();
    const destination = path.resolve(out);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ToolResponse>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(interrupted());
      }, SCREENSHOT_WRITE_TIMEOUT_MS);
    });
    const isCurrent = () => !controller.signal.aborted && canPublish();
    const removeStaging = (directory: string | undefined) => directory
      ? fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {})
      : Promise.resolve();

    // Stage privately on the same filesystem. Nothing here touches the caller's path,
    // so a refusal or timeout during staging leaves the destination exactly as it was.
    type Staged = { stagingDirectory: string; stagingFile: string };
    let stagingDirectory: string | undefined;
    const stage = async(): Promise<Staged | ToolResponse> => {
      try {
        if (!await this.regularOrMissing(destination)) return failed;
        if (!isCurrent()) return interrupted();
        stagingDirectory = await fs.promises.mkdtemp(path.join(path.dirname(destination), '.sulla-screenshot-'));
        const stagingFile = path.join(stagingDirectory, 'capture.png');
        await fs.promises.writeFile(stagingFile, Buffer.from(pixels, 'base64'), {
          flag: 'wx', mode: 0o600, signal: controller.signal,
        });
        return { stagingDirectory, stagingFile };
      } catch {
        return interrupted();
      }
    };

    const staging = stage();
    let outcome: Staged | ToolResponse;
    try {
      outcome = await Promise.race([staging, timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (!('stagingFile' in outcome)) {
      // Timed out or refused: discard any staging output, including one that completes later.
      void staging.then(() => removeStaging(stagingDirectory));
      await removeStaging(stagingDirectory);
      return outcome;
    }

    try {
      // Final authorization runs before publication. The atomic rename is the single
      // publication point and is never undone, so a refusal can't leave a published file
      // behind or destroy a file that was already at the destination.
      if (!isCurrent()) return interrupted();
      if (!await this.regularOrMissing(destination)) return failed;
      if (!isCurrent()) return interrupted();
      await fs.promises.rename(outcome.stagingFile, destination);
    } catch {
      return interrupted();
    } finally {
      await removeStaging(outcome.stagingDirectory);
    }
    return { successBoolean: true, responseString: JSON.stringify({ ...parsed, data: { ...metadata, path: out } }) };
  }

  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const app = typeof input.app === 'string' ? input.app : undefined;
    if (this.isBlocked(app)) return refusal();
    if (this.platform !== 'darwin') return { successBoolean: false, responseString: 'Desktop control is only available on macOS' };
    const started = Date.now();
    const tool = this.name;
    let action = tool;
    let response: ToolResponse | undefined;
    let auditedApp = app;
    const gatedRead = ['snapshot', 'get', 'find', 'list_windows', 'screenshot'].includes(tool);
    const revision = this.targetPolicy.beginRead();
    const readDenied = () => gatedRead && !this.targetPolicy.canPublish(revision);
    if (readDenied()) return refusal();
    let ownRead = false;
    const ownReadDenied = () => ownRead && !this.targetPolicy.canPublish(revision);
    const check = async(target: string, windowId?: string) => {
      if (this.targetPolicy.isOwnApp(target)) ownRead = true;
      if (readDenied() || ownReadDenied()) return refusal();
      const result = await this.inspectTarget(target, windowId);
      ownRead ||= result.own;
      return readDenied() || ownReadDenied() ? refusal() : result.denied;
    };
    const refOwner = (ref: unknown) => this.snapshotRegistry.lookup(snapshotId(validateRef(ref)));
    let screenshot: { parsed: any; out: string } | undefined;
    let refs: { parsed: any; app: string; windowId?: string } | undefined;
    try {
      const args: string[] = [];
      if (input.headed === true) args.push('--headed');
      switch (tool) {
      case 'permissions':
        args.push('permissions'); bool(args, '--guide', input.guide); action = input.guide ? 'guide' : 'read'; break;
      case 'list_apps':
        args.push('list-apps'); flag(args, '--app', validateText(input.app, 'app')); break;
      case 'list_windows': {
        const target = validateText(input.app, 'app');
        args.push('list-windows'); flag(args, '--app', target);
        break;
      }
      case 'snapshot': {
        const target = validateText(input.app, 'app', true)!;
        const owner = input.root ? refOwner(input.root) : { app: target, windowId: input.window_id };
        if (!owner) { response = refusal(); break; }
        const denied = await check(owner.app, owner.windowId);
        if (denied || ownReadDenied()) { response = denied ?? refusal(); break; }
        args.push('snapshot', '--app', target); flag(args, '--window-id', validateText(input.window_id, 'window_id')); if (input.interactive_only !== false) args.push('-i'); bool(args, '--compact', input.compact); bool(args, '--skeleton', input.skeleton); if (input.root) args.push('--root', validateRef(input.root));
        const result = await run(args); response = result.response; refs = { parsed: result.parsed, app: owner.app, windowId: owner.windowId }; break; }
      case 'find': {
        const target = validateText(input.app, 'app', true)!;
        const owner = input.root ? refOwner(input.root) : { app: target, windowId: input.window_id };
        if (!owner) { response = refusal(); break; }
        const denied = await check(owner.app, owner.windowId);
        if (denied || ownReadDenied()) { response = denied ?? refusal(); break; }
        args.push('find', '--app', target); flag(args, '--window-id', validateText(input.window_id, 'window_id')); for (const k of ['role','name','value','text','description','native_id'] as const) flag(args, `--${ k.replace('_','-') }`, validateText(input[k], k)); if (input.root) args.push('--root', validateRef(input.root)); flag(args, '--limit', input.limit); const result = await run(args); response = result.response; refs = { parsed: result.parsed, app: owner.app, windowId: owner.windowId }; break; }
      case 'get': { const ref = validateRef(input.ref); const owner = this.snapshotRegistry.lookup(snapshotId(ref)); auditedApp = owner?.app; if (!owner || this.isBlocked(owner.app)) { response = refusal(); break; } const denied = await check(owner.app, owner.windowId); if (denied) { response = denied; break; }
        args.push('get', ref); flag(args, '--property', validateText(input.property, 'property')); break; }
      case 'act': { const ref = validateRef(input.ref); const owner = this.snapshotRegistry.lookup(snapshotId(ref)); auditedApp = owner?.app; if (!owner || this.isBlocked(owner.app)) { response = refusal(); break; } const denied = await check(owner.app, owner.windowId); if (denied) { response = denied; break; }
        const map: Record<string,string> = { double_click:'double-click', right_click:'right-click', set_value:'set-value', scroll_to:'scroll-to' }; const cmd = map[input.action] ?? input.action; if (!['click','double-click','right-click','type','set-value','clear','focus','select','toggle','check','uncheck','expand','collapse','scroll','scroll-to','press'].includes(cmd)) throw new Error('Unsupported desktop action.'); action = cmd;
        if (cmd === 'press') { args.push('press', validateText(input.keys, 'keys', true)!); flag(args, '--app', owner.app); }
        else { args.push(cmd, ref); if (cmd === 'type') args.push(validateText(input.text, 'text', true)!); if (cmd === 'set-value' || cmd === 'select') args.push(validateText(input.value, 'value', true)!); flag(args, '--direction', validateText(input.direction, 'direction')); flag(args, '--amount', input.amount); } break; }
      case 'screenshot': {
        const target = validateText(input.app, 'app', true)!;
        const denied = await check(target, input.window_id);
        if (denied || ownReadDenied()) { response = denied ?? refusal(); break; }
        const out = validateText(input.path, 'path') ?? path.join(os.tmpdir(), `sulla-desktop-${ Date.now() }.png`);
        args.push('screenshot', '--app', target); flag(args, '--window-id', validateText(input.window_id, 'window_id'));
        // Don't let the helper write pixels before main rechecks the fill revision.
        const { parsed } = await runParsed(args, 15_000, INLINE_SCREENSHOT_LIMIT);
        if (parsed?.ok && parsed.data?.format === 'png' && typeof parsed.data.data === 'string') {
          screenshot = { parsed, out };
          response = { successBoolean: true, responseString: '' };
        } else {
          response = { successBoolean: false, responseString: 'Desktop screenshot failed.' };
        }
        break;
      }
      case 'app': { const op = validateText(input.action, 'action', true)!; const commands: Record<string,string> = { launch:'launch', close_app:'close-app', focus_window:'focus-window', resize:'resize-window', move:'move-window', minimize:'minimize', maximize:'maximize', restore:'restore' }; const cmd=commands[op]; if (!cmd) throw new Error('Unsupported app action.'); action=op; const target=validateText(input.app,'app',op==='launch'||op==='close_app'); if (this.isBlocked(target) || this.isBlocked(input.title)) { response=refusal(); break; } args.push(cmd); if (op==='launch'||op==='close_app') args.push(target!); else { flag(args,'--app',target); flag(args,'--window-id',validateText(input.window_id,'window_id')); } if (op==='focus_window') flag(args,'--title',validateText(input.title,'title')); flag(args,'--width',input.width); flag(args,'--height',input.height); flag(args,'--x',input.x); flag(args,'--y',input.y); break; }
      case 'clipboard': { const op=validateText(input.action,'action',true)!; action=op; if (op==='get') args.push('clipboard-get'); else if (op==='set') args.push('clipboard-set',validateText(input.text,'text',true)!); else if (op==='clear') args.push('clipboard-clear'); else throw new Error('Unsupported clipboard action.'); break; }
      case 'wait': {
        if (input.element || input.window || input.text) {
          const owner = input.element ? refOwner(input.element) : null;
          if (input.element && !owner) { response = refusal(); break; }
          const target = owner?.app ?? app;
          if (target) {
            const denied = await check(target, owner?.windowId);
            if (denied) { response = denied; break; }
          } else {
            ownRead = true; // With no explicit target the helper can use a Sulla window.
          }
        }
        args.push('wait'); if (input.ms != null) args.push(String(input.ms)); flag(args,'--element',input.element ? validateRef(input.element):undefined); flag(args,'--window',validateText(input.window,'window')); flag(args,'--text',validateText(input.text,'text')); flag(args,'--app',validateText(input.app,'app')); flag(args,'--timeout',input.timeout); break; }
      case 'guide': { const desktop=await run(['skills','get','desktop']); if (!desktop.response.successBoolean) { response=desktop.response; break; } const platform=await run(['skills','get','platform']); response={ successBoolean: platform.response.successBoolean, responseString: `${ desktop.response.responseString }\n\n${ platform.response.responseString }` }; break; }
      default: throw new Error(`Unknown desktop tool: ${ tool }`);
      }
      if (!response) response = (readDenied() || ownReadDenied()) ? refusal() : (await run(args, tool === 'wait' ? 35_000 : 15_000)).response;
    } catch (error) { response = { successBoolean: false, responseString: (error as Error).message }; }
    await audit(tool, auditedApp, action, response.successBoolean, Date.now() - started);
    if (readDenied() || ownReadDenied()) return refusal();
    if (screenshot) return this.publishScreenshot(screenshot.parsed, screenshot.out, () => !readDenied() && !ownReadDenied());
    if (refs) this.rememberSnapshotRefs(refs.parsed, refs.app, refs.windowId);
    return response;
  }
}
